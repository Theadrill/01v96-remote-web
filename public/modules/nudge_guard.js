/**
 * =========================================================================================
 * CORE: NudgeGuard (modules/nudge_guard.js) — paridade de segurança com public_new
 * =========================================================================================
 * Registro global único de "stops" de auto-repeat (botões +/- mantidos pressionados).
 *
 * Por que existe:
 * - Todo auto-repeat baseado em setTimeout/setInterval fica órfão quando o elemento alvo
 *   é removido do DOM (innerHTML = '', re-render, troca de tela, sync) sem que o
 *   pointerup chegue ao botão. Sem um listener global, o loop continua emitindo
 *   comandos MIDI para a mesa indefinidamente.
 * - Centralizar aqui garante UM único ponto de interrupção para qualquer controlador
 *   (ChannelStrip, Macro Fader, Volume Geral, EQ, Dynamics, FX Stepper).
 *
 * API pública (window.NudgeGuard):
 * - register(stopFn)   -> função de desregistro
 * - unregister(stopFn) -> boolean
 * - stopAll(reason)    -> quantidade de stops executados
 * - createAutoRepeat({ stop, maxMs = 10000 }) -> { arm(), disarm(), isArmed() }
 *     Encapsula o registro no guard + watchdog de duração máxima (teto de 10 s),
 *     evitando duplicar essa lógica em cada controlador.
 * - isAlive(el)        -> elemento ainda conectado ao DOM? (isConnected com fallback)
 * - activeCount() / isActive()
 *
 * Listeners globais instalados uma única vez:
 *   window   pointerup (capture), pointercancel (capture), blur
 *   document visibilitychange (hidden)
 *   socket   'disconnect'
 * =========================================================================================
 */

(function (global) {
    'use strict';

    var DEFAULT_MAX_MS = 10000;

    var activeStops = [];
    var installed = false;
    var socketHooked = false;

    /**
     * Verifica se um elemento ainda está no DOM.
     * Em ambientes de teste (mock) `isConnected` pode ser undefined: tratamos como vivo.
     * @param {Element|null|undefined} el
     * @returns {boolean}
     */
    function isAlive(el) {
        if (!el) return false;
        return el.isConnected !== false;
    }

    /**
     * Remove um stop do registro (não o executa).
     * @param {Function} stopFn
     * @returns {boolean} true se estava registrado
     */
    function unregister(stopFn) {
        var idx = activeStops.indexOf(stopFn);
        if (idx === -1) return false;
        activeStops.splice(idx, 1);
        return true;
    }

    /**
     * Registra um stop de auto-repeat.
     * @param {Function} stopFn
     * @returns {Function} função de desregistro
     */
    function register(stopFn) {
        if (typeof stopFn !== 'function') {
            return function () {};
        }
        if (activeStops.indexOf(stopFn) === -1) {
            activeStops.push(stopFn);
        }
        hookSocket();
        return function () {
            unregister(stopFn);
        };
    }

    /**
     * Executa e remove TODOS os stops ativos.
     * @param {string} [reason] motivo ('window:pointerup', 'watchdog', 'initUI', ...)
     * @returns {number} quantidade de stops executados
     */
    function stopAll(reason) {
        if (activeStops.length === 0) return 0;

        // Snapshot + limpeza antes de executar: um stop pode tentar desregistrar a si mesmo.
        var snapshot = activeStops.slice();
        activeStops.length = 0;

        var stopped = 0;
        for (var i = 0; i < snapshot.length; i++) {
            try {
                snapshot[i](reason || 'stopAll');
                stopped++;
            } catch (err) {
                if (global.console && typeof global.console.error === 'function') {
                    global.console.error('[NudgeGuard] Falha ao interromper auto-repeat:', reason, err);
                }
            }
        }
        return stopped;
    }

    /**
     * Cria uma sessão de auto-repeat: registra o stop no guard e arma um watchdog
     * de duração máxima. Reutilizado por todos os controladores com botões +/-.
     *
     * @param {{ stop: Function, maxMs?: number }} options
     * @returns {{ arm: Function, disarm: Function, isArmed: Function }}
     */
    function createAutoRepeat(options) {
        options = options || {};
        var stopFn = options.stop;
        var maxMs = Number(options.maxMs);
        if (!isFinite(maxMs) || maxMs <= 0) maxMs = DEFAULT_MAX_MS;

        var watchdog = null;
        var guardUnreg = null;

        function disarm() {
            if (watchdog) {
                clearTimeout(watchdog);
                watchdog = null;
            }
            if (guardUnreg) {
                guardUnreg();
                guardUnreg = null;
            }
        }

        function arm() {
            disarm();
            guardUnreg = register(function (reason) {
                disarm();
                if (typeof stopFn === 'function') stopFn(reason);
            });
            watchdog = setTimeout(function () {
                disarm();
                if (typeof stopFn === 'function') stopFn('watchdog');
            }, maxMs);
        }

        return {
            arm: arm,
            disarm: disarm,
            isArmed: function () {
                return watchdog !== null;
            }
        };
    }

    /**
     * Liga o listener de 'disconnect' no socket, uma única vez.
     * Tolerante a ordem de carregamento e a ambientes sem socket (Node/testes).
     * @returns {boolean} true se o socket já está "hookado"
     */
    function hookSocket() {
        if (socketHooked) return true;

        var sock = null;
        try {
            sock = (typeof socket !== 'undefined') ? socket : global.socket;
        } catch (err) {
            sock = global.socket;
        }
        if (!sock || typeof sock.on !== 'function') return false;

        try {
            sock.on('disconnect', function () {
                stopAll('socket:disconnect');
            });
            socketHooked = true;
        } catch (err) {
            return false;
        }
        return true;
    }

    /**
     * Instala os listeners globais (executado uma única vez no carregamento).
     */
    function install() {
        if (installed) return;
        installed = true;

        if (typeof global.addEventListener === 'function') {
            global.addEventListener('pointerup', function () {
                stopAll('window:pointerup');
            }, true);
            global.addEventListener('pointercancel', function () {
                stopAll('window:pointercancel');
            }, true);
            global.addEventListener('blur', function () {
                stopAll('window:blur');
            });
        }

        var doc = global.document;
        if (doc && typeof doc.addEventListener === 'function') {
            doc.addEventListener('visibilitychange', function () {
                if (doc.hidden) stopAll('visibility:hidden');
            });
        }

        hookSocket();
    }

    var NudgeGuard = {
        version: '1.0.0',
        register: register,
        unregister: unregister,
        stopAll: stopAll,
        createAutoRepeat: createAutoRepeat,
        isAlive: isAlive,
        activeCount: function () {
            return activeStops.length;
        },
        isActive: function () {
            return activeStops.length > 0;
        }
    };

    install();

    global.NudgeGuard = NudgeGuard;

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = NudgeGuard;
    }
})(typeof window !== 'undefined' ? window : globalThis);
