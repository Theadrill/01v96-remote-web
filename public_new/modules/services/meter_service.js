/**
 * =========================================================================================
 * SERVICE: Meter Service (meter_service.js)
 * =========================================================================================
 * Responsabilidades:
 * - Ciclo de vida do motor WASM (MeterEngine + MidiDispatcher) com retry automático
 *   quando a página abre antes do servidor estar online.
 * - Sincronização da tabela de calibração (steps.json -> MeterEngine).
 * - Cache de elementos DOM dos medidores + IntersectionObserver com revalidação ao
 *   retornar para a aba (visibilitychange).
 * - Loop de renderização 60fps (requestAnimationFrame), aplicação no DOM (desktop,
 *   mobile, outs e mini-fader) e medidores de Dynamics/GR.
 * - Configuração de FPS local e throttling MIDI via WASM.
 * =========================================================================================
 */

(function () {
    'use strict';

    const METER_CARD_SELECTOR =
        '#faders-container .channel-strip-wrapper, ' +
        '#master-container .channel-strip-wrapper, ' +
        '.faders-area .channel-strip-wrapper, ' +
        '.channel-strip-wrapper, ' +
        '.faders-area > .fader-card, ' +
        '.faders-area > .fader-card-desktop, ' +
        '#master-container .fader-card-desktop, ' +
        '#master-container .fader-card';

    const isMobileAgent = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

    // --- DOM Cache & Visibility Observer ---
    let faderCardsCache = null;
    let meterElementsCache = null;
    let cardToMeterCacheMap = new WeakMap();
    let meterVisibilityObserver = null;
    let lastPeakTime = new Array(80).fill(0);

    // --- Render Timing ---
    let currentMeterFPS = 30;
    let lastWasmRenderTime = performance.now();
    let renderLoopStarted = false;

    // --- WASM Engines ---
    let wasmExportsRef = null;
    let wasmMeterEngine = null;
    let wasmMeterView = null; // TRUE zero-copy view da memória WASM
    let wasmMidiDispatcher = null;
    let wasmLoadPromise = null;
    let wasmLoadAttempts = 0;
    let calibrationLoadedToWasm = false;
    let pendingWasmThrottleMs = null;

    // --- Socket.emit Throttling Hook ---
    let originalSocketEmit = null;
    let socketEmitPatched = false;

    function patchSocketEmitForWasm() {
        if (socketEmitPatched || typeof socket === 'undefined' || !socket || typeof socket.emit !== 'function') {
            return;
        }
        // Fase 5: com o ControlOutbox ativo, ele é o throttle/coalesce dos
        // controles — o dispatcher WASM não deve embrulhar o emit por cima.
        if (typeof ControlOutbox !== 'undefined' && ControlOutbox && typeof ControlOutbox.isActive === 'function' && ControlOutbox.isActive()) {
            return;
        }
        originalSocketEmit = socket.emit;
        socketEmitPatched = true;

        socket.emit = function (eventName, data) {
            if (eventName === 'control' && wasmMidiDispatcher && data && typeof data === 'object') {
                const { type, channel, value } = data;
                if (type !== undefined && channel !== undefined && value !== undefined) {
                    const now = performance.now();
                    const canSend = wasmMidiDispatcher.push_event(type, channel, value, now);
                    if (!canSend) return this; // Retido pelo WASM
                }
            }
            return originalSocketEmit.apply(this, arguments);
        };
    }

    function queryMeterCards() {
        const allWrappers = document.querySelectorAll(METER_CARD_SELECTOR);
        return Array.from(allWrappers).filter((el) => !el.closest('#miniFaderContext'));
    }

    function resetFaderCache() {
        faderCardsCache = null;
        meterElementsCache = null;
        cardToMeterCacheMap = new WeakMap();
        if (meterVisibilityObserver) {
            meterVisibilityObserver.disconnect();
        }
    }

    function setupMeterObserver() {
        if (meterVisibilityObserver) meterVisibilityObserver.disconnect();

        meterVisibilityObserver = new IntersectionObserver((entries) => {
            entries.forEach((entry) => {
                const cached = cardToMeterCacheMap.get(entry.target);
                if (cached) {
                    cached.isVisible = entry.isIntersecting;
                }
            });
        }, {
            root: null,
            rootMargin: '150px', // Renderiza um pouco antes de entrar na tela
            threshold: 0.01
        });
    }

    function buildMeterCache() {
        // Exclude #miniFaderContext — mini-fader meters are handled separately
        // by the dedicated mini-fader handler in applyMetersToDOM (activeConfigChannel block).
        faderCardsCache = queryMeterCards();
        if (!faderCardsCache || !faderCardsCache.length) {
            meterElementsCache = null;
            return;
        }
        meterElementsCache = new Array(faderCardsCache.length);
        cardToMeterCacheMap = new WeakMap();

        if (!meterVisibilityObserver) setupMeterObserver();
        else meterVisibilityObserver.disconnect(); // Reseta os observadores antigos

        for (let i = 0; i < faderCardsCache.length; i++) {
            const card = faderCardsCache[i];
            const cachedObj = {
                card,
                dataCh: card.getAttribute('data-ch'),
                partnerCh: card.getAttribute('data-partner-ch'),
                curtains: Array.from(card.querySelectorAll('.desk-vu-fill, .desk-meter-curtain')),
                mobileCurtains: Array.from(card.querySelectorAll('.mobile-meter-curtain')),
                peakLed: card.querySelector('.desk-peak-led.peak-l, .peak-l, .desk-peak-led, .mobile-peak-led'),
                peakLedR: card.querySelector('.desk-peak-led.peak-r, .peak-r'),
                hasMeter: card.classList.contains('has-meter') || card.classList.contains('has-paired-meter'),
                isPeakActive: false,
                isVisible: true // Inicialmente true, o observer atualiza logo em seguida
            };
            meterElementsCache[i] = cachedObj;
            cardToMeterCacheMap.set(card, cachedObj);

            if (meterVisibilityObserver) meterVisibilityObserver.observe(card);
        }
    }

    function clearAllMeters() {
        if (!meterElementsCache) return;
        for (let i = 0; i < meterElementsCache.length; i++) {
            const cached = meterElementsCache[i];
            if (!cached || !cached.card) continue;

            cached.card.classList.remove('has-meter', 'has-paired-meter', 'peak-glow');
            cached.hasMeter = false;

            if (cached.curtains) {
                cached.curtains.forEach((curtain) => {
                    if (curtain) {
                        curtain.style.clipPath = 'inset(100% 0 0 0)';
                    }
                });
            }
            if (cached.mobileCurtains) {
                cached.mobileCurtains.forEach((curtain) => {
                    if (curtain) {
                        curtain.style.clipPath = 'inset(100% 0 0 0)';
                    }
                });
            }
            if (cached.peakLed) {
                cached.peakLed.classList.remove('active');
            }
            if (cached.peakLedR) {
                cached.peakLedR.classList.remove('active');
            }
            cached.isPeakActive = false;
        }
    }

    function toggleMusicianMeters() {
        window.showMetersInMusicianMode = !window.showMetersInMusicianMode;
        localStorage.setItem('01v96_musician_meters', window.showMetersInMusicianMode);
        const btn = document.getElementById('musicianMetersBtn');
        if (btn) {
            if (window.showMetersInMusicianMode) {
                btn.textContent = 'OCULTAR NÍVEIS';
                btn.classList.add('active');
                buildMeterCache();
            } else {
                btn.textContent = 'MOSTRAR NÍVEIS';
                btn.classList.remove('active');
                clearAllMeters();
            }
        }
    }

    function refreshWasmMeterView() {
        if (!wasmMeterEngine || !wasmExportsRef) return null;
        if (!wasmMeterView || wasmMeterView.byteLength === 0) {
            const ptr = wasmMeterEngine.get_levels_ptr();
            wasmMeterView = new Float32Array(wasmExportsRef.memory.buffer, ptr, 80);
        }
        return wasmMeterView;
    }

    function tryLoadCalibration() {
        if (calibrationLoadedToWasm || !wasmMeterEngine) return false;

        if (!window.meterCalibration || !window.meterCalibration.inputs || !window.meterCalibration.master) {
            return false;
        }

        const inputsArray = new Float32Array(33);
        const masterArray = new Float32Array(33);
        for (let i = 0; i <= 32; i++) {
            inputsArray[i] = calibrateStep(i, false);
            masterArray[i] = calibrateStep(i, true);
        }
        wasmMeterEngine.set_calibration_tables(inputsArray, masterArray);
        calibrationLoadedToWasm = true;
        console.log("[WASM] Calibration tables loaded into MeterEngine");
        return true;
    }

    function startRenderLoop() {
        if (renderLoopStarted || window.location.pathname.startsWith('/canvas')) {
            return;
        }
        renderLoopStarted = true;
        lastWasmRenderTime = performance.now();
        requestAnimationFrame(wasmRenderLoop);
    }

    function initWasm() {
        if (wasmMeterEngine) {
            tryLoadCalibration();
            startRenderLoop();
            return Promise.resolve(wasmMeterEngine);
        }
        if (wasmLoadPromise) {
            return wasmLoadPromise;
        }

        // Em retries após erro offline, adiciona cache-buster para evitar módulo rejeitado em cache no Chromium
        const specifier = wasmLoadAttempts === 0
            ? '../../wasm/client_wasm.js'
            : `../../wasm/client_wasm.js?retry=${Date.now()}`;
        wasmLoadAttempts++;

        wasmLoadPromise = import(specifier).then(async (wasm) => {
            const wasmExports = await wasm.default();
            wasmExportsRef = wasmExports;
            window.wasmExports = wasmExports; // Exporta as instâncias internas e a memória WASM
            window.wasm = wasm; // EXPOSING GLOBALLY FOR EQ.JS (As classes MeterEngine, etc)

            wasmMeterEngine = new wasm.MeterEngine(80);
            window.wasmMeterEngine = wasmMeterEngine; // Expose globally for canvas_engine.js
            wasmMeterEngine.set_decay_rate(0.1); // Queda suave calibrada para escala 0-100

            // TRUE ZERO COPY: Float32Array apontando diretamente para o ponteiro de memória no WASM
            wasmMeterView = null;
            refreshWasmMeterView();
            console.log("[WASM] MeterEngine initialized (TRUE zero-copy view)");

            wasmMidiDispatcher = new wasm.MidiDispatcher(
                pendingWasmThrottleMs !== null ? pendingWasmThrottleMs : 16
            );
            console.log("[WASM] MidiDispatcher initialized");

            tryLoadCalibration();
            startRenderLoop();
            return wasmMeterEngine;
        }).catch((err) => {
            console.error("[WASM] Failed to load MeterEngine/MidiDispatcher:", err);
            return null;
        }).finally(() => {
            wasmLoadPromise = null;
        });

        return wasmLoadPromise;
    }

    function ensureReady() {
        patchSocketEmitForWasm();

        const hasCalibration = Boolean(
            window.meterCalibration &&
            window.meterCalibration.inputs &&
            window.meterCalibration.master
        );

        if (!hasCalibration && typeof window.loadMeterSteps === 'function') {
            window.loadMeterSteps().then(() => {
                tryLoadCalibration();
            });
        } else {
            tryLoadCalibration();
        }

        if (!wasmMeterEngine) {
            initWasm();
        } else {
            startRenderLoop();
        }
    }

    function applyServerConfig(savedConfig) {
        if (!savedConfig) return;

        const fpsMobile = savedConfig.meter_fps_mobile !== undefined ? savedConfig.meter_fps_mobile : 60;
        const fpsDesktop = savedConfig.meter_fps_desktop !== undefined ? savedConfig.meter_fps_desktop : 60;

        const localFps = localStorage.getItem('meter_fps_override');
        if (localFps && !isNaN(localFps)) {
            currentMeterFPS = parseInt(localFps, 10);
        } else {
            currentMeterFPS = isMobileAgent ? fpsMobile : fpsDesktop;
        }

        const inputLocalFps = document.getElementById('inputLocalFps');
        if (inputLocalFps) {
            inputLocalFps.value = currentMeterFPS;
        }

        if (savedConfig.wasm_throttle_ms !== undefined) {
            pendingWasmThrottleMs = savedConfig.wasm_throttle_ms;
            if (wasmMidiDispatcher) {
                wasmMidiDispatcher.set_throttle(savedConfig.wasm_throttle_ms);
            }
        }
    }

    function saveLocalFps(val) {
        if (!val || isNaN(val)) {
            localStorage.removeItem('meter_fps_override');
            alert("FPS Local removido. Recarregue a página para usar o padrão.");
            return;
        }
        const newFps = parseInt(val, 10);
        if (newFps >= 5 && newFps <= 60) {
            localStorage.setItem('meter_fps_override', newFps);
            currentMeterFPS = newFps;
        }
    }

    function _updateMeterElementLevel(el, percent) {
        if (!el) return;
        if (el.classList.contains('desk-vu-fill') || el.classList.contains('mobile-meter-curtain') || el.classList.contains('vu-l') || el.classList.contains('vu-r')) {
            const topInset = Math.max(0, Math.min(100, 100 - percent)).toFixed(1);
            el.style.clipPath = `inset(${topInset}% 0 0 0)`;
        } else {
            el.style.transform = `translateZ(0) scaleY(${1 - (percent / 100)})`;
        }
    }

    function applyMetersToDOM(smoothedLevels, now) {
        if (!meterElementsCache || !smoothedLevels) return;

        const isOuts = typeof outsMode !== 'undefined' && outsMode;

        if (isOuts) {
            // No modo OUTS, mapeamos os índices recebidos para Mix/Bus/Master
            for (let i = 0; i < meterElementsCache.length; i++) {
                const cached = meterElementsCache[i];
                if (!cached || !cached.card || !cached.isVisible) continue;

                let levelIdx = -1;
                if (cached.dataCh === 'master') levelIdx = 32;
                else if (i < 8) levelIdx = 36 + i;       // Mix 1-8
                else if (i < 16) levelIdx = 44 + (i - 8); // Bus 1-8
                else levelIdx = parseInt(cached.dataCh, 10);

                if (levelIdx >= 0 && levelIdx < smoothedLevels.length) {
                    const finalPercent = smoothedLevels[levelIdx];
                    let isPeaking = finalPercent >= 98;
                    let partnerPercent = 0;

                    if (cached.curtains && cached.curtains.length > 0) {
                        _updateMeterElementLevel(cached.curtains[0], finalPercent);

                        if (cached.curtains.length > 1 && (cached.dataCh === 'master' || (levelIdx >= 60 && levelIdx <= 66))) {
                            const pIdx = (cached.dataCh === 'master') ? 33 : (levelIdx + 1);
                            if (pIdx < smoothedLevels.length) {
                                partnerPercent = smoothedLevels[pIdx];
                                _updateMeterElementLevel(cached.curtains[1], partnerPercent);
                                if (partnerPercent >= 98) isPeaking = true;
                            }
                        }
                    } else if (cached.mobileCurtains && cached.mobileCurtains.length > 0) {
                        if (!cached.hasMeter) {
                            cached.card.classList.add('has-meter');
                            cached.hasMeter = true;
                        }
                        _updateMeterElementLevel(cached.mobileCurtains[0], finalPercent);

                        if (cached.mobileCurtains.length > 1 && (cached.dataCh === 'master' || (levelIdx >= 60 && levelIdx <= 66))) {
                            const pIdx = (cached.dataCh === 'master') ? 33 : (levelIdx + 1);
                            if (pIdx < smoothedLevels.length) {
                                partnerPercent = smoothedLevels[pIdx];
                                _updateMeterElementLevel(cached.mobileCurtains[1], partnerPercent);
                                if (partnerPercent >= 98) isPeaking = true;
                            }
                        }
                    }

                    if (cached.peakLed) {
                        if (isPeaking) {
                            if (!cached.isPeakActive) {
                                cached.peakLed.classList.add('active');
                                if (cached.peakLedR && partnerPercent >= 98) cached.peakLedR.classList.add('active');
                                cached.card.classList.add('peak-glow');
                                cached.isPeakActive = true;
                            }
                        } else {
                            if (cached.isPeakActive) {
                                cached.peakLed.classList.remove('active');
                                if (cached.peakLedR) cached.peakLedR.classList.remove('active');
                                cached.card.classList.remove('peak-glow');
                                cached.isPeakActive = false;
                            }
                        }
                    }
                }
            }
        } else {
            // Modo normal: 0-31 Canais e Master
            for (let i = 0; i < meterElementsCache.length; i++) {
                const cached = meterElementsCache[i];
                if (!cached || !cached.card || !cached.isVisible) continue;

                const levelIdx = (cached.dataCh === 'master') ? 32 : parseInt(cached.dataCh, 10);

                if (levelIdx >= 0 && levelIdx < smoothedLevels.length) {
                    const finalPercent = smoothedLevels[levelIdx];
                    let isPeaking = finalPercent >= 98;
                    let partnerPercent = 0;

                    if (cached.curtains && cached.curtains.length > 0) {
                        _updateMeterElementLevel(cached.curtains[0], finalPercent);

                        const s = (typeof channelStates !== 'undefined' && levelIdx < 32) ? channelStates[levelIdx] : null;
                        const pIdx = (cached.dataCh === 'master') ? 33 :
                            ((s && s.paired && s.pairedWith !== null) ? s.pairedWith :
                                ((levelIdx >= 60 && levelIdx <= 66) ? levelIdx + 1 : null));

                        if (pIdx !== null && cached.curtains.length > 1 && pIdx < smoothedLevels.length) {
                            partnerPercent = smoothedLevels[pIdx];
                            _updateMeterElementLevel(cached.curtains[1], partnerPercent);
                            if (partnerPercent >= 98) isPeaking = true;
                        }
                    } else if (cached.mobileCurtains && cached.mobileCurtains.length > 0) {
                        if (!cached.hasMeter) {
                            cached.card.classList.add('has-meter');
                            cached.hasMeter = true;
                        }
                        _updateMeterElementLevel(cached.mobileCurtains[0], finalPercent);

                        const s = (typeof channelStates !== 'undefined' && levelIdx < 32) ? channelStates[levelIdx] : null;
                        const pIdx = (cached.dataCh === 'master') ? 33 :
                            ((s && s.paired && s.pairedWith !== null) ? s.pairedWith :
                                ((levelIdx >= 60 && levelIdx <= 66) ? levelIdx + 1 : null));

                        if (pIdx !== null && cached.mobileCurtains.length > 1 && pIdx < smoothedLevels.length) {
                            partnerPercent = smoothedLevels[pIdx];
                            _updateMeterElementLevel(cached.mobileCurtains[1], partnerPercent);
                            if (partnerPercent >= 98) isPeaking = true;
                        }
                    }

                    if (isPeaking) {
                        lastPeakTime[levelIdx] = now;
                        if (!cached.isPeakActive) {
                            if (cached.peakLed) cached.peakLed.classList.add('active');
                            if (cached.peakLedR && partnerPercent >= 98) cached.peakLedR.classList.add('active');
                            cached.card.classList.add('peak-glow');
                            cached.isPeakActive = true;
                        }
                    } else if (now - (lastPeakTime[levelIdx] || 0) > 1000) {
                        if (cached.isPeakActive) {
                            if (cached.peakLed) cached.peakLed.classList.remove('active');
                            if (cached.peakLedR) cached.peakLedR.classList.remove('active');
                            cached.card.classList.remove('peak-glow');
                            cached.isPeakActive = false;
                        }
                    }
                }
            }
        }

        // --- Suporte ao METER do Mini Fader (no modal de config) ---
        if (typeof activeConfigChannel !== 'undefined' && activeConfigChannel !== null) {
            // ID format: strip_mini_${ch} (ChannelStrip.render sets wrapper.id = `strip_${cfg.id}` where cfg.id = 'mini_' + ch)
            let miniCardId = `strip_mini_${activeConfigChannel}`;
            if (activeConfigChannel === 52) miniCardId = 'strip_mini_master';
            else if (activeConfigChannel >= 36 && activeConfigChannel <= 43) miniCardId = `strip_mini_m${activeConfigChannel - 36}`;
            else if (activeConfigChannel >= 44 && activeConfigChannel <= 51) miniCardId = `strip_mini_b${activeConfigChannel - 44}`;
            else if (activeConfigChannel >= 60 && activeConfigChannel <= 67) miniCardId = `strip_mini_st${Math.floor((activeConfigChannel - 60) / 2)}`;

            const miniCard = document.getElementById(miniCardId);
            if (miniCard) {
                const isMasterMini = (activeConfigChannel === 52 || activeConfigChannel === 'master');
                const levelIdx = isMasterMini ? 32 : activeConfigChannel;
                const finalPercent = smoothedLevels[levelIdx] || 0;

                const deskCurtains = miniCard.querySelectorAll('.desk-vu-fill, .desk-meter-curtain');
                const mobileCurtains = miniCard.querySelectorAll('.mobile-meter-curtain');
                const peakLed = miniCard.querySelector('.desk-peak-led.peak-l, .desk-peak-led, .mobile-peak-led');
                const peakLedR = miniCard.querySelector('.desk-peak-led.peak-r');

                let isPeaking = finalPercent >= 98;
                let partnerPercent = 0;

                if (deskCurtains.length > 0) {
                    _updateMeterElementLevel(deskCurtains[0], finalPercent);

                    if (deskCurtains.length > 1) {
                        const s = (typeof channelStates !== 'undefined' && levelIdx < 32) ? channelStates[levelIdx] : null;
                        const pIdx = isMasterMini ? 33 :
                            ((s && s.paired && s.pairedWith !== null) ? s.pairedWith :
                                ((levelIdx >= 60 && levelIdx <= 66) ? levelIdx + 1 : null));

                        if (pIdx !== null && pIdx < smoothedLevels.length) {
                            partnerPercent = smoothedLevels[pIdx];
                            _updateMeterElementLevel(deskCurtains[1], partnerPercent);
                            if (partnerPercent >= 98) isPeaking = true;
                        }
                    }
                } else if (mobileCurtains.length > 0) {
                    if (!miniCard.classList.contains('has-meter')) miniCard.classList.add('has-meter');
                    _updateMeterElementLevel(mobileCurtains[0], finalPercent);

                    if (mobileCurtains.length > 1) {
                        const s = (typeof channelStates !== 'undefined' && levelIdx < 32) ? channelStates[levelIdx] : null;
                        const pIdx = isMasterMini ? 33 :
                            ((s && s.paired && s.pairedWith !== null) ? s.pairedWith :
                                ((levelIdx >= 60 && levelIdx <= 66) ? levelIdx + 1 : null));

                        if (pIdx !== null && pIdx < smoothedLevels.length) {
                            partnerPercent = smoothedLevels[pIdx];
                            _updateMeterElementLevel(mobileCurtains[1], partnerPercent);
                            if (partnerPercent >= 98) isPeaking = true;
                        }
                    }
                } else {
                    if (!miniCard.classList.contains('has-meter')) miniCard.classList.add('has-meter');
                    miniCard.style.backgroundSize = `100% ${finalPercent}%`;
                }

                if (isPeaking) {
                    if (peakLed) peakLed.classList.add('active');
                    if (peakLedR && partnerPercent >= 98) peakLedR.classList.add('active');
                    miniCard.classList.add('peak-glow');
                } else {
                    if (peakLed) peakLed.classList.remove('active');
                    if (peakLedR) peakLedR.classList.remove('active');
                    miniCard.classList.remove('peak-glow');
                }
            }
        }
    }

    function wasmRenderLoop(now) {
        requestAnimationFrame(wasmRenderLoop);

        // Em modo canvas, apenas faz o tick do MIDI dispatcher — o canvas_engine gerencia render
        const isCanvasMode = window.location.pathname.startsWith('/canvas');

        if (!wasmMeterEngine) return;

        // --- WASM Throttler (despachante) ---
        if (wasmMidiDispatcher && originalSocketEmit && typeof socket !== 'undefined') {
            const pending = wasmMidiDispatcher.tick(now);
            for (let i = 0; i < pending.length; i++) {
                const parts = pending[i].split(':');
                if (parts.length === 3) {
                    originalSocketEmit.call(socket, 'control', {
                        type: parts[0],
                        channel: parseInt(parts[1], 10),
                        value: parseFloat(parts[2])
                    });
                }
            }
        }

        if (isCanvasMode || (typeof musicianMode !== 'undefined' && musicianMode && !window.showMetersInMusicianMode)) {
            return;
        }

        // Fail-safe: rebuild cache if DOM cards exist but cache was cleared (e.g. after modal open/close)
        if (!meterElementsCache) {
            const visibleCards = queryMeterCards();
            if (visibleCards.length > 0) {
                buildMeterCache();
            }
        }
        if (!meterElementsCache) {
            return;
        }

        if (currentMeterFPS > 0) {
            const renderInterval = 1000 / currentMeterFPS;
            if (now - lastWasmRenderTime < renderInterval) return;
        }

        // Calcula tempo decorrido para balística correta a qualquer frame rate,
        // limitando saltos grandes quando a aba volta de inatividade
        const rawDeltaMs = now - lastWasmRenderTime;
        lastWasmRenderTime = now;
        const deltaMs = Math.max(0, Math.min(rawDeltaMs, 100));

        // Executa a balística in-place no WASM (void, sem alocação)
        wasmMeterEngine.render_frame(deltaMs);

        // Lê diretamente da memória do WASM — sem cópia, sem GC (auto-recupera se a memória crescer)
        const view = refreshWasmMeterView();
        if (view) {
            applyMetersToDOM(view, now);
        }
    }

    function handleRawPacket(rawBytes) {
        if (typeof musicianMode !== 'undefined' && musicianMode && !window.showMetersInMusicianMode) return;

        // Cache preenchido na primeira vez ou após resetFaderCache
        if (!faderCardsCache) {
            buildMeterCache();
        }

        if (wasmMeterEngine) {
            wasmMeterEngine.processar_pacote_sysex(new Uint8Array(rawBytes));
        }

        // --- Atualização em tempo real das meters internas de Gate/Comp se o modal estiver aberto ---
        if (typeof activeConfigChannel !== 'undefined' && activeConfigChannel !== null && wasmMeterEngine) {
            const isMaster = activeConfigChannel === 'master' || activeConfigChannel === 52;
            const levelIdx = isMaster ? 32 : activeConfigChannel;
            const rawStep = wasmMeterEngine.get_raw_step(levelIdx);

            const source = isMaster
                ? (window.meterCalibration ? window.meterCalibration.master : null)
                : (window.meterCalibration ? window.meterCalibration.inputs : null);
            const dbVal = (source && source[rawStep]) !== undefined ? source[rawStep] : -138;

            const gateMeter = document.getElementById('gateMeter');
            if (gateMeter && typeof mapDynDbToPercent === 'function') {
                gateMeter.style.width = `${mapDynDbToPercent(dbVal * 10, 'gate')}%`;
            }

            const compMeter = document.getElementById('compMeter');
            if (compMeter && typeof mapDynDbToPercent === 'function') {
                compMeter.style.width = `${mapDynDbToPercent(dbVal * 10, 'comp')}%`;
            }
        }
    }

    function handleGrMeter(data) {
        if (!data || typeof activeConfigChannel === 'undefined' || activeConfigChannel === null) return;
        if (data.channel !== activeConfigChannel) return;

        const step = data.raw_step;
        const percent = Math.min(Math.max(((4095 - step) / 767) * 100, 0), 100);

        if (data.type === 'gate') {
            const el = document.getElementById('gateGrMeter');
            if (el) el.style.width = `${percent.toFixed(1)}%`;
        } else if (data.type === 'comp') {
            const el = document.getElementById('compGrMeter');
            if (el) el.style.width = `${percent.toFixed(1)}%`;
        }
    }

    // Revalida o observer/cache e garante WASM + calibração ao trazer a aba para primeiro plano
    // (cobre abas abertas em segundo plano via clique do meio que nunca desconectaram o socket)
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            ensureReady();
            buildMeterCache();
        }
    });

    // API pública modular
    const MeterService = {
        ensureReady,
        initWasm,
        tryLoadCalibration,
        buildCache: buildMeterCache,
        resetCache: resetFaderCache,
        clearAll: clearAllMeters,
        toggleMusicianMeters,
        applyServerConfig,
        saveLocalFps,
        handleRawPacket,
        handleGrMeter,
        getStatus() {
            return {
                wasmReady: Boolean(wasmMeterEngine),
                calibrationReady: calibrationLoadedToWasm,
                renderLoopStarted,
                currentMeterFPS,
                cachedCards: meterElementsCache ? meterElementsCache.length : 0,
                visibleCards: meterElementsCache ? meterElementsCache.filter((c) => c && c.isVisible).length : 0
            };
        }
    };

    window.MeterService = MeterService;

    // Aliases globais para total compatibilidade com views, componentes e handlers inline do HTML
    window.resetFaderCache = resetFaderCache;
    window.buildMeterCache = buildMeterCache;
    window.clearAllMeters = clearAllMeters;
    window.toggleMusicianMeters = toggleMusicianMeters;
    window.saveLocalFps = saveLocalFps;

    // Inicialização automática no boot
    ensureReady();
})();
