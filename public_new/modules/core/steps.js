window.meterCalibration = {};

let _meterStepsLoadPromise = null;

function hasValidMeterCalibration() {
    return Boolean(
        window.meterCalibration &&
        window.meterCalibration.inputs &&
        window.meterCalibration.master
    );
}

async function loadMeterSteps(forceReload = false) {
    if (!forceReload && hasValidMeterCalibration()) {
        return window.meterCalibration;
    }
    if (_meterStepsLoadPromise) {
        return _meterStepsLoadPromise;
    }

    _meterStepsLoadPromise = (async () => {
        try {
            const response = await fetch('steps.json?t=' + Date.now());
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const data = await response.json();
            if (!data || !data.inputs || !data.master) {
                throw new Error('Formato inválido em steps.json');
            }
            window.meterCalibration = data;
            console.log("✅ [METERS] Calibração de steps carregada:", window.meterCalibration);
            if (window.MeterService && typeof window.MeterService.tryLoadCalibration === 'function') {
                window.MeterService.tryLoadCalibration();
            }
            return window.meterCalibration;
        } catch (e) {
            console.error("❌ [METERS] Erro ao carregar steps.json do servidor:", e && e.message ? e.message : e);
            return null;
        } finally {
            _meterStepsLoadPromise = null;
        }
    })();

    return _meterStepsLoadPromise;
}

window.loadMeterSteps = loadMeterSteps;
window.hasValidMeterCalibration = hasValidMeterCalibration;

/**
 * Converte o step bruto da mesa (0-32) para a porcentagem de preenchimento (0-100)
 * baseado na calibração manual feita em steps.json, garantindo alinhamento
 * com a escala visual do mixer (fader curve).
 */
window.calibrateStep = function (step, isMaster = false) {
    // Se o step for 32 (PICO/CLIP), forçamos 100% de preenchimento na hora
    if (step >= 32) return 100;

    const source = isMaster ? window.meterCalibration.master : window.meterCalibration.inputs;
    if (!source) return 0;

    const dbValue = source[step];

    // Se não houver valor definido para esse step, consideramos -inf
    if (dbValue === undefined || dbValue <= -138) return 0;

    const rawVal = dbToRaw(dbValue);
    let percent = (rawVal / 1023) * 100;

    // Curva de sensibilidade no topo (Step 32 / Clip)
    // CLIP ARTIFICIAL: Se chegar nos 98%, "pula" pro topo (100%)
    if (percent >= 98) percent = 100;

    return percent;
};

// Inicializa o carregamento
loadMeterSteps();
