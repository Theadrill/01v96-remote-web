/**
 * =========================================================================================
 * SCREEN CONTROLLER: Channel Setup - Dynamics Tab Coordinator (channel_setup_dynamics.js)
 * =========================================================================================
 * Responsabilidade:
 * - Controlador de tela da aba de Dinâmica (DYN) dentro da Central de Edição do Canal.
 * - Orquestra a renderização combinada dos painéis de Gate e Compressor para o canal ativo.
 * - Gerencia o ciclo de vida do polling de Ganho de Redução (GR) e nudges de parâmetros.
 *
 * Plano de Transição (Fase 7):
 * - Este controlador passará a consumir o widget integrador `modules/components/dynamics.js`,
 *   que por sua vez encapsula os componentes visuais puros de Gate e Compressor.
 * =========================================================================================
 */

let dynNudgeInterval = null;
let dynNudgeTimeout = null;
let dynNudgeSession = null;

window.startDynNudge = function(sliderId, dir, ch, type) {
    const doNudge = (step = dir) => {
        const sl = document.getElementById(sliderId);
        // Blindagem: if the panel was rebuilt (tab switch / re-render) the slider is gone.
        if (!sl || sl.isConnected === false) {
            window.stopDynNudge();
            return;
        }

        let val = parseInt(sl.value);
        val += step;

        if (val < parseInt(sl.min)) val = parseInt(sl.min);
        if (val > parseInt(sl.max)) val = parseInt(sl.max);

        sl.value = val;
        // Dispara o oninput para atualizar o label local
        sl.dispatchEvent(new Event('input'));
        // Envia para a mesa
        if (typeof socket !== 'undefined' && socket) {
            socket.emit('control', { type, channel: ch, value: val });
        }
    };

    stopDynNudge();
    doNudge();

    // Delay inicial de 500ms antes de começar a repetir
    dynNudgeTimeout = setTimeout(() => {
        dynNudgeInterval = setInterval(() => {
            doNudge();
        }, 100);
    }, 500);

    // Interrupção global + watchdog de 10 s (NudgeGuard)
    if (typeof window !== 'undefined' && window.NudgeGuard && typeof window.NudgeGuard.createAutoRepeat === 'function') {
        dynNudgeSession = window.NudgeGuard.createAutoRepeat({ stop: window.stopDynNudge, maxMs: 10000 });
        dynNudgeSession.arm();
    }
};

window.stopDynNudge = function() {
    if (dynNudgeTimeout) {
        clearTimeout(dynNudgeTimeout);
        dynNudgeTimeout = null;
    }
    if (dynNudgeInterval) {
        clearInterval(dynNudgeInterval);
        dynNudgeInterval = null;
    }
    if (dynNudgeSession) {
        dynNudgeSession.disarm();
        dynNudgeSession = null;
    }
};

const DEFAULT_GR_METER_RENEW_INTERVAL_MS = 6000;
let grPollingInterval = null;
let grPollingChannel = null;
let grPollingIntervalMs = null;

function getDynamicsMeterPollIntervalMs() {
    const raw = window.meterPollConfig && window.meterPollConfig.dynamics;
    const num = Number(raw);
    return Number.isFinite(num) && num > 0
        ? Math.max(50, Math.round(num))
        : DEFAULT_GR_METER_RENEW_INTERVAL_MS;
}

function emitDynamicsRequest(ch, metersOnly) {
    if (typeof socket !== 'undefined' && socket) {
        const payload = metersOnly ? { channel: ch, metersOnly: true } : { channel: ch };
        socket.emit('requestDynamics', payload);
    }
}

function scheduleGrPolling(ch) {
    if (grPollingInterval) {
        clearInterval(grPollingInterval);
        grPollingInterval = null;
    }
    const intervalMs = getDynamicsMeterPollIntervalMs();
    grPollingChannel = ch;
    grPollingIntervalMs = intervalMs;
    grPollingInterval = setInterval(() => {
        if (typeof activeConfigTab !== 'undefined' && activeConfigTab === 'dyn' && activeConfigChannel === ch) {
            emitDynamicsRequest(ch, true);
        } else {
            window.stopGrPolling();
        }
    }, intervalMs);
}

window.startGrPolling = function(ch) {
    window.stopGrPolling();
    if (ch === null || ch === undefined) return;
    const isMaster = ch === 'master' || ch === 52;
    const isSupported = isMaster
        || (typeof ch === 'number' && (ch <= 31 || (ch >= 36 && ch <= 51)));
    if (!isSupported) return;

    emitDynamicsRequest(ch, false);
    scheduleGrPolling(ch);
};

window.refreshGrPollingInterval = function() {
    if (grPollingInterval !== null && grPollingChannel !== null) {
        if (getDynamicsMeterPollIntervalMs() !== grPollingIntervalMs) {
            scheduleGrPolling(grPollingChannel);
        }
    }
};

window.stopGrPolling = function() {
    if (grPollingInterval) {
        clearInterval(grPollingInterval);
        grPollingInterval = null;
    }
    grPollingChannel = null;
    grPollingIntervalMs = null;
};

function renderDynamics(ch) {
    const body = document.querySelector('.ch-modal-body');

    // Configura o contêiner principal para Dynamics
    body.style.flexDirection = 'column';
    body.style.alignItems = 'stretch';
    body.style.overflowY = 'auto';

    body.innerHTML = ''; // Limpa o corpo

    const container = document.createElement('div');
    container.className = 'dyn-container';
    body.appendChild(container);

    // Chama os módulos específicos para renderizar dentro do contêiner
    if (typeof renderGate === 'function') {
        renderGate(container, ch);
    }

    if (typeof renderCompressor === 'function') {
        renderCompressor(container, ch);
    }

    // Inicia o polling contínuo de dinâmicas/GR para o canal selecionado
    if (typeof window.startGrPolling === 'function') {
        window.startGrPolling(ch);
    }
}
