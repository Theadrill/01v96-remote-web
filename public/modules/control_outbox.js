/**
 * ControlOutbox (Fase 5) — camada única de transporte dos comandos de controle.
 *
 * Intercepta `socket.emit` (SocketProxy em public_new, socket cru em public) e
 * classifica cada evento:
 *  - Grupo A (control/setPan/changeFxParam): coalesce por chave em
 *    `pendingMap`, despacho em lotes `controlBatch` com ACK do servidor
 *    (leading-edge via microtask + janela de `batchIntervalMs` para o arrasto),
 *    TTL anti-zumbi e reenvio idempotente em timeout de ACK.
 *  - Grupo B (ações críticas): direto online; offline bloqueia com aviso.
 *  - Grupo C (telemetria): direto online; offline descarta em silêncio.
 *  - Grupo D (todo o resto): direto, sem tocar.
 *
 * O mesmo arquivo serve aos dois frontends: resolve o socket via
 * `getUnderlyingSocket()` quando existe (proxy) ou usa o socket cru.
 * A classificação de toggle espelha `is_discrete` do servidor
 * (`server_rust/src/midi/ramp.rs`) para o `smooth` conversar com a rampa.
 */
(function () {
    'use strict';

    // ------------------------------------------------------------------ config
    var config = {
        ttlMs: 4000,
        batchIntervalMs: 60,
        ackTimeoutMs: 2500,
        reconnectBannerDelayMs: 1500,
        // Espelho do servidor (portsList.controlConfig) para a janela em que
        // os degraus da rampa ainda podem chegar e mover o polegar alheio.
        rampEnabled: false,
        rampMaxSteps: 5,
        rampStepIntervalMs: 60,
        rampAlways: false,
    };

    // ------------------------------------------------------------ classificação
    var GROUP_B_EVENTS = {
        recallScene: true, saveScene: true, deleteScene: true, pairChannel: true,
        resetConfig: true, restartServer: true, resetDmx: true,
        assignCustomScene: true, copyCustomSceneToCurrent: true, forceSync: true,
        toggle_channel_lock: true, sysex: true, setFxInput: true, setFxOutput: true,
    };
    var GROUP_C_EVENTS = {
        rtaHeartbeat: true, rtaAudioHeartbeat: true,
        requestFxMeters: true, requestFxSlotParams: true,
    };
    // Mesmos marcadores de `is_discrete` no servidor (toggles nunca rampeiam).
    var TOGGLE_MARKERS = [
        'On', 'Solo', 'Phase', 'Global', 'PrePoint', 'AUXTypeIndex', 'ChannelIn',
        'Insert', 'OutputPatch', 'MeterSetup', 'Pair', 'BusAssign', 'StereoAssign', 'EQMode',
    ];

    function isToggleType(type) {
        if (typeof type !== 'string') return true;
        for (var i = 0; i < TOGGLE_MARKERS.length; i++) {
            if (type.indexOf(TOGGLE_MARKERS[i]) !== -1) return true;
        }
        return type.indexOf('kInputBus/') === 0 || type.endsWith('Pre');
    }

    function isPairControl(data) {
        return !!(data && typeof data.type === 'string' && data.type.indexOf('Pair') !== -1);
    }

    function isGroupC(event, data) {
        if (GROUP_C_EVENTS[event]) return true;
        return event === 'requestDynamics' && !!(data && data.metersOnly === true);
    }

    // -------------------------------------------------------------------- chave
    function chKey(channel) {
        // "master" (setPan legado) e 52 são o mesmo alvo.
        return channel === 'master' ? '52' : String(channel);
    }
    function controlKey(type, channel) { return 'control:' + type + ':' + chKey(channel); }
    function panKey(channel) { return 'setPan:' + chKey(channel); }
    function fxKey(slot, param) { return 'fx:' + slot + ':' + param; }

    // --------------------------------------------------------------------- estado
    var attachedSocket = null;
    var rawEmit = null; // emit original (proxy ou cru), ANTES do embrulho
    var installed = false;
    var pendingMap = new Map(); // key -> entry
    var inFlightBatch = null; // { batchId, entries: Map<key, entry>, sentAt }
    var recentRampUntil = new Map(); // key -> timestamp (janela de degraus)
    var seq = 0;
    var lastDispatchAt = 0;
    var flushTimer = null;
    var ackTimer = null;
    var bannerTimer = null;
    var syncDrainTimer = null;
    var microtaskQueued = false;

    function now() { return Date.now(); }
    function isConnected() {
        return !!(attachedSocket && attachedSocket.connected);
    }
    function rawSocket() {
        if (!attachedSocket) return null;
        return typeof attachedSocket.getUnderlyingSocket === 'function'
            ? attachedSocket.getUnderlyingSocket()
            : attachedSocket;
    }
    function emitRaw(event, data, rest) {
        if (!rawEmit) return attachedSocket;
        return rest && rest.length
            ? rawEmit.call(attachedSocket, event, data, ...rest)
            : rawEmit.call(attachedSocket, event, data);
    }
    function warnBlocked() {
        try {
            if (typeof OverlayInfo !== 'undefined' && OverlayInfo && typeof OverlayInfo.show === 'function') {
                OverlayInfo.show('warning', 'SEM CONEXÃO — AÇÃO NÃO EXECUTADA');
            }
        } catch (e) { /* OverlayInfo é opcional */ }
    }

    // --------------------------------------------------------------- serialização
    function serialize(entry, smooth) {
        var p = entry.payload;
        if (entry.kind === 'control') {
            return { kind: 'control', type: p.type, channel: p.channel, value: p.value, smooth: smooth };
        }
        if (entry.kind === 'setPan') {
            return { kind: 'setPan', channel: p.channel, value: p.value, smooth: smooth };
        }
        return { kind: 'changeFxParam', slot: p.slot, param: p.param, value: p.value, smooth: smooth };
    }

    function makeEntry(kind, payload, key, isToggle) {
        return {
            key: key,
            kind: kind,
            payload: payload,
            isToggle: isToggle,
            updatedAt: now(),
            coalescedCount: 1,
            fromOffline: !isConnected(),
        };
    }

    // ------------------------------------------------------------------ despacho
    function purgeExpired(at) {
        var t = at || now();
        pendingMap.forEach(function (entry, key) {
            if (t - entry.updatedAt > config.ttlMs) pendingMap.delete(key);
        });
        recentRampUntil.forEach(function (until, key) {
            if (t > until) recentRampUntil.delete(key);
        });
    }

    function scheduleFlush() {
        if (!isConnected() || inFlightBatch || pendingMap.size === 0) return;
        if (flushTimer || microtaskQueued) return;
        var elapsed = now() - lastDispatchAt;
        if (elapsed >= config.batchIntervalMs) {
            microtaskQueued = true;
            // Microtask: todas as emissões síncronas do mesmo tick (ex.: macro
            // com 8 canais) entram no mesmo lote, com latência ~0 online.
            Promise.resolve().then(function () {
                microtaskQueued = false;
                flushNow();
            });
        } else {
            flushTimer = setTimeout(function () {
                flushTimer = null;
                flushNow();
            }, config.batchIntervalMs - elapsed);
        }
    }

    function flushNow() {
        purgeExpired();
        if (!isConnected() || inFlightBatch || pendingMap.size === 0) return;

        var entries = new Map();
        pendingMap.forEach(function (entry) { entries.set(entry.key, entry); });
        pendingMap.clear();

        var batchId = 'ob_' + now() + '_' + (++seq);
        var sentAt = now();
        var items = [];
        var rampWindowMs = config.rampMaxSteps * config.rampStepIntervalMs + 300;
        entries.forEach(function (entry) {
            // Uso normal (arrasto online) = só coalescing, sem rampa: o
            // `smooth` só vale para dreno offline (reconexão) ou pedido
            // explícito do chamador (payload.smooth === true, ex.: macro),
            // e apenas quando a rampa está habilitada (`midi_ramp_enabled`).
            var smooth = config.rampEnabled && !entry.isToggle &&
                (entry.fromOffline || entry.payload.smooth === true);
            items.push(serialize(entry, smooth));
            if (config.rampEnabled && !entry.isToggle && (smooth || config.rampAlways)) {
                recentRampUntil.set(entry.key, sentAt + rampWindowMs);
            }
        });

        inFlightBatch = { batchId: batchId, entries: entries, sentAt: sentAt };
        lastDispatchAt = sentAt;
        ackTimer = setTimeout(handleAckTimeout, config.ackTimeoutMs);
        emitRaw('controlBatch', { batchId: batchId, items: items });
    }

    function restoreEntries(entries) {
        // Devolve ao pendingMap o que ainda está dentro do TTL e não foi
        // substituído por um valor mais novo da mesma chave.
        var t = now();
        entries.forEach(function (entry, key) {
            if (pendingMap.has(key)) return;
            if (t - entry.updatedAt > config.ttlMs) return;
            var restored = {
                key: entry.key, kind: entry.kind, payload: entry.payload,
                isToggle: entry.isToggle, updatedAt: entry.updatedAt,
                coalescedCount: entry.coalescedCount, fromOffline: true,
            };
            pendingMap.set(key, restored);
        });
    }

    function handleAckTimeout() {
        ackTimer = null;
        if (!inFlightBatch) return;
        var timedOut = inFlightBatch;
        inFlightBatch = null;
        restoreEntries(timedOut.entries);
        if (isConnected()) scheduleFlush();
    }

    function handleAck(data) {
        if (!data || !inFlightBatch || data.batchId !== inFlightBatch.batchId) return;
        var done = inFlightBatch;
        inFlightBatch = null;
        if (ackTimer) { clearTimeout(ackTimer); ackTimer = null; }
        if (data.ok === false) restoreEntries(done.entries); // ex.: sem setup
        if (pendingMap.size > 0) scheduleFlush();
    }

    // ----------------------------------------------------------------- lifecycle
    function clearBannerTimer() {
        if (bannerTimer) { clearTimeout(bannerTimer); bannerTimer = null; }
    }
    function hideBanner() {
        clearBannerTimer();
        try {
            if (typeof OverlayInfo !== 'undefined' && OverlayInfo && typeof OverlayInfo.hidePersistent === 'function') {
                OverlayInfo.hidePersistent('reconnecting');
            }
        } catch (e) { /* opcional */ }
    }
    function maybeShowBanner() {
        clearBannerTimer();
        var doc = typeof document !== 'undefined' ? document : null;
        var splash = doc && typeof doc.getElementById === 'function' ? doc.getElementById('splashScreen') : null;
        var splashHidden = !splash || (splash.style && splash.style.display === 'none');
        if (!splashHidden) return;
        bannerTimer = setTimeout(function () {
            bannerTimer = null;
            try {
                if (typeof OverlayInfo !== 'undefined' && OverlayInfo && typeof OverlayInfo.showPersistent === 'function') {
                    OverlayInfo.showPersistent('reconnecting', 'reconnecting', 'RECONECTANDO...');
                }
            } catch (e) { /* opcional */ }
        }, config.reconnectBannerDelayMs);
    }

    function cleanupSendBuffer() {
        var raw = rawSocket();
        if (!raw || !Array.isArray(raw.sendBuffer)) return;
        var drop = {
            control: true, setPan: true, changeFxParam: true, controlBatch: true,
            recallScene: true, saveScene: true, deleteScene: true, pairChannel: true,
            rtaHeartbeat: true, rtaAudioHeartbeat: true,
            requestFxMeters: true, requestFxSlotParams: true,
        };
        raw.sendBuffer = raw.sendBuffer.filter(function (p) {
            return !(p && Array.isArray(p.data) && drop[p.data[0]]);
        });
    }

    function onDisconnect() {
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
        if (ackTimer) { clearTimeout(ackTimer); ackTimer = null; }
        if (inFlightBatch) {
            var lost = inFlightBatch;
            inFlightBatch = null;
            restoreEntries(lost.entries);
        }
        cleanupSendBuffer();
        var doc = typeof document !== 'undefined' ? document : null;
        // Aba oculta: o próprio app desconectou de propósito — sem alarme.
        if (doc && doc.visibilityState === 'hidden') {
            clearBannerTimer();
            return;
        }
        maybeShowBanner();
    }

    function onConnect() {
        hideBanner();
        if (syncDrainTimer) { clearTimeout(syncDrainTimer); syncDrainTimer = null; }
        // Se o 'sync' não vier, drena pendentes válidos após 600 ms.
        syncDrainTimer = setTimeout(function () {
            syncDrainTimer = null;
            onSyncComplete();
        }, 600);
    }

    function onSyncComplete() {
        if (syncDrainTimer) { clearTimeout(syncDrainTimer); syncDrainTimer = null; }
        hideBanner();
        purgeExpired();
        scheduleFlush();
    }

    // --------------------------------------------------------------- interceptação
    function enqueue(kind, payload, key, isToggle) {
        var existing = pendingMap.get(key);
        if (existing) {
            existing.payload = payload;
            existing.updatedAt = now();
            existing.coalescedCount += 1;
            existing.fromOffline = existing.fromOffline || !isConnected();
            existing.isToggle = isToggle;
        } else {
            pendingMap.set(key, makeEntry(kind, payload, key, isToggle));
        }
        scheduleFlush();
    }

    function wrappedEmit(event, data, ...rest) {
        var self = this;
        // Callback de ACK do Socket.IO (3º arg.): preserva o comportamento
        // legado passando direto, fora do batch.
        if (rest.length > 0) return emitRaw(event, data, rest);

        // Grupo B: ações críticas — nunca acumulam offline.
        var isCritical = !!GROUP_B_EVENTS[event] || (event === 'control' && isPairControl(data));
        if (isCritical) {
            if (!isConnected()) { warnBlocked(); return self; }
            return emitRaw(event, data);
        }

        // Grupo C: telemetria descartável offline.
        if (isGroupC(event, data)) {
            if (!isConnected()) return self;
            return emitRaw(event, data);
        }

        // Grupo A: controles idempotentes via outbox.
        if (event === 'control' && data && typeof data === 'object' &&
            data.type !== undefined && data.channel !== undefined && data.value !== undefined) {
            enqueue('control', data, controlKey(data.type, data.channel), isToggleType(data.type));
            return self;
        }
        if (event === 'setPan' && data && typeof data === 'object' &&
            data.channel !== undefined && data.value !== undefined) {
            enqueue('setPan', data, panKey(data.channel), false);
            return self;
        }
        if (event === 'changeFxParam' && data && typeof data === 'object' &&
            data.slot !== undefined && data.param !== undefined && data.value !== undefined) {
            var fxToggle = data.param === 52 || data.param === 49;
            enqueue('changeFxParam', data, fxKey(data.slot, data.param), fxToggle);
            return self;
        }

        // Grupo D (e payloads incompletos): direto, como sempre foi.
        return emitRaw(event, data);
    }

    function attach(socket) {
        if (!socket || typeof socket.emit !== 'function' || installed) return false;
        attachedSocket = socket;
        rawEmit = socket.emit;
        socket.emit = wrappedEmit;
        installed = true;
        if (typeof socket.on === 'function') {
            socket.on('controlBatchAck', handleAck);
            socket.on('connect', onConnect);
            socket.on('disconnect', onDisconnect);
        }
        return true;
    }

    function resolveSocket() {
        try { if (typeof socket !== 'undefined' && socket) return socket; } catch (e) { /* noop */ }
        var w = typeof window !== 'undefined' ? window : null;
        return (w && (w.socket || w.socketProxy)) || null;
    }

    // ------------------------------------------------------------------ consultas
    function entryValid(entry) { return !!entry && (now() - entry.updatedAt <= config.ttlMs); }
    function isPendingKey(key) {
        return entryValid(pendingMap.get(key)) ||
            !!(inFlightBatch && entryValid(inFlightBatch.entries.get(key)));
    }
    function isEchoBlockedKey(key) {
        if (!config.rampEnabled) return false;
        // Apenas a janela de uma rampa smooth já despachada bloqueia o eco
        // (degraus intermediários não devem mover o polegar de quem já está
        // no alvo). Pendente/em voo NÃO bloqueia: macros via MixerAPI só
        // emitem e dependem do eco do servidor para virar o estado local —
        // bloquear o eco de toggle/fader deixava a UI do executor divergente
        // da mesa até o próximo sync (bug observado ao vivo no smart toggle).
        var until = recentRampUntil.get(key);
        return until !== undefined && now() <= until;
    }

    function updateConfig(cfg) {
        if (!cfg || typeof cfg !== 'object') return;
        if (Number.isFinite(cfg.control_outbox_ttl_ms)) config.ttlMs = cfg.control_outbox_ttl_ms;
        if (Number.isFinite(cfg.control_batch_interval_ms)) config.batchIntervalMs = cfg.control_batch_interval_ms;
        if (typeof cfg.midi_ramp_enabled === 'boolean') {
            config.rampEnabled = cfg.midi_ramp_enabled;
            if (!config.rampEnabled) recentRampUntil.clear();
        }
        if (Number.isFinite(cfg.midi_ramp_max_steps)) config.rampMaxSteps = cfg.midi_ramp_max_steps;
        if (Number.isFinite(cfg.midi_ramp_step_interval_ms)) config.rampStepIntervalMs = cfg.midi_ramp_step_interval_ms;
        if (typeof cfg.midi_ramp_always === 'boolean') config.rampAlways = cfg.midi_ramp_always;
        // Janela mudou: força reavaliação do flush agendado.
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; scheduleFlush(); }
    }

    var api = {
        isActive: function () { return installed; },
        updateConfig: updateConfig,
        onSyncComplete: onSyncComplete,
        isControlPending: function (type, channel) { return isPendingKey(controlKey(type, chKey(channel))); },
        isPanPending: function (channel) { return isPendingKey(panKey(channel)); },
        isFxParamPending: function (slot, param) { return isPendingKey(fxKey(slot, param)); },
        // Verdadeiro apenas durante a janela de degraus de uma rampa smooth
        // já despachada: o frontend não deve deixar o update mover o polegar.
        // Toggles nunca bloqueiam — o eco deles é a única fonte que vira o
        // estado local de comandos emitidos via MixerAPI (macros).
        isControlEchoBlocked: function (type, channel) {
            return !isToggleType(type) && isEchoBlockedKey(controlKey(type, chKey(channel)));
        },
        isPanEchoBlocked: function (channel) { return isEchoBlockedKey(panKey(channel)); },
        isFxParamEchoBlocked: function (slot, param) {
            return param !== 52 && param !== 49 && isEchoBlockedKey(fxKey(slot, param));
        },
        // Introspecção (testes/diagnóstico).
        pendingCount: function () { return pendingMap.size; },
        inFlightBatchId: function () { return inFlightBatch ? inFlightBatch.batchId : null; },
        _config: config,
    };

    if (typeof window !== 'undefined') window.ControlOutbox = api;

    // Auto-attach no carregamento: globals.js (proxy ou cru) já rodou antes.
    attach(resolveSocket());

    // Cobre o caso de o socket ser (re)criado depois (proxy troca o raw por
    // baixo, mas o objeto embrulhado é o mesmo — attach continua válido).
    api.attach = attach;
    api._resolveSocket = resolveSocket;
})();
