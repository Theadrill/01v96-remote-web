// --- CONSTANTES DA MESA 01V96 ---
const EQ_MIN_FREQ = 20;
const EQ_MAX_FREQ = 20000;
const EQ_MIN_GAIN = -18;
const EQ_MAX_GAIN = 18;

// Conversor de Sysex Yamaha 01V96 para Valor Numérico (10-bit Param Change)
// Formato esperado: [0, 0, msb, lsb] (últimos 2 bytes carregam os 10 bits: MSB(0-7) e LSB(0-127))
function sysexToVal(bytes) {
    if (!Array.isArray(bytes)) return bytes; // Fallback se já for número
    const len = bytes.length;
    if (len < 2) return 0;
    return (bytes[len - 2] << 7) | bytes[len - 1];
}

// Conversores: 01V96 - Fader (0-1023) p/ Valores Reais
function rawToFreq(raw) {
    if (raw === undefined || raw === null) return 1000;
    let v = sysexToVal(raw); 
    if (isNaN(v)) return 1000;
    
    // Tratamento 01V96 (Original Revertido): Mesa envia índices diretamente (0-124).
    // Clampa o índice para o range da 01V96 (0-124) para evitar erros no BiquadFilter
    if (v > 124) v = 124;
    if (v < 0) v = 0;
    
    // Formula exata baseada nos logs da 01V96: f = 15.625 * 2^(v/12)
    return 15.625 * Math.pow(2, v / 12);
}
function freqToRaw(freq) {
    if (isNaN(freq) || freq <= 0) return 72;
    // v = index (0-124)
    const index = Math.round(12 * Math.log2(freq / 15.625));
    // Clampa o índice para o range da 01V96 (0-124)
    return Math.max(0, Math.min(124, index));
}
function rawToGain(raw) {
    if (raw === undefined || raw === null) return 0;
    let v = sysexToVal(raw);
    if (isNaN(v)) return 0;
    // Proteção básica p/ evitar ganhos fora dos 18dB
    if (v > 180) v = 180;
    if (v < -180) v = -180;
    return v / 10; 
}
function gainToRaw(gain) {
    return Math.round(gain * 10);
}
function rawToQ(raw) {
    if (raw === undefined || raw === null) return 0.707;
    let v = sysexToVal(raw);
    if (isNaN(v)) return 0.707;
    
    // Proteção: Range PEAKING da 01V96 é 0-40.
    if (v > 120) v = 40; 
    
    // Fator de escala 0.7 para "alargar" e ficar fiel ao visual da 01V96
    return 0.7 * (0.1 * Math.pow(10, (40 - v) / 20));
}

// --- ESTADO GLOBAL ---
let eqContext = null;
let eqBands = []; 
let eqAnimationId = null;
let eqCanvas = null;
let eqCtx = null;
let activeBandIdx = -1; // Banda sendo arrastada no momento
let selectedBandIdx = -1; // Banda focada para o ajuste de Q e visibilidade de UI
let longPressTimeout = null;
let longPressOccurred = false;
let dragOccurred = false;
let startPos = { x: 0, y: 0 };
let bubbleHideTimer = null; // Timer para ocultar o balão de Q
let showBubbleRequest = false; // Flag de controle de visibilidade temporária do balão
const DBLTAP_MS = 500; // Janela de tempo p/ considerar dois toques como "duplo-toque"
let lastTapBandIdx = -1;
let lastTapTime = 0;
let lastTapPos = { x: 0, y: 0 };

// Na 01V96, HPF/LPF só está ativo quando o código de modo em Q E a chave On estão ligados juntos.
// - LowQ >= 42 com hpfOn=0 -> HPF selecionado mas desligado (bypass)
// - LowQ <= 40 com hpfOn=1 -> Peaking normal com bit hpfOn residual em 1
function isLowHPFActive(lowBand) {
    if (!lowBand) return false;
    return sysexToVal(lowBand.q) >= 42 && sysexToVal(lowBand.hpfOn) === 1;
}
function isHighLPFActive(highBand) {
    if (!highBand) return false;
    return sysexToVal(highBand.q) >= 43 && sysexToVal(highBand.lpfOn) === 1;
}
function isBandPassBypassed(bandKey, bandData) {
    if (!bandData) return false;
    const qRaw = sysexToVal(bandData.q);
    if (bandKey === 'low') return qRaw >= 42 && sysexToVal(bandData.hpfOn) !== 1;
    if (bandKey === 'high') return qRaw >= 43 && sysexToVal(bandData.lpfOn) !== 1;
    return false;
}
function ensurePeakingQIfBypassed(ch, chState, b, label, prefix) {
    if (b.filter.type !== 'peaking' || !chState || !chState.eq || !chState.eq[b.key]) return;
    if (isBandPassBypassed(b.key, chState.eq[b.key])) {
        chState.eq[b.key].q = 20;
        b.filter.Q.value = rawToQ(20);
        socket.emit('control', { type: `${prefix}EQ/kEQ${label}Q`, channel: ch, value: 20 });
    }
}

function initEQEngine(ch) {
    if (!eqContext) eqContext = new (window.AudioContext || window.webkitAudioContext)();
    
    let state = getChannelStateById(ch) || { eq: {} };
    const chEq = state.eq || {};
    eqBands = [];
    
    const lowData = chEq.low || {};
    const highData = chEq.high || chEq.hi || {};
    
    // Detecção de Modo baseada nos códigos de Q e nas chaves HPF/LPF
    let lowMode = 'peaking';
    const lowQRaw = sysexToVal(lowData.q);
    
    if (lowQRaw === 41) {
        lowMode = 'lowshelf';
    } else if (isLowHPFActive(lowData)) {
        lowMode = 'highpass';
    }
    const lowBypassedHPF = isBandPassBypassed('low', lowData);
    const safeInitLowQ = (lowQRaw > 40) ? 20 : lowQRaw;
    
    let highMode = 'peaking';
    const highQRaw = sysexToVal(highData.q);
    
    if (highQRaw === 41 || highQRaw === 42) {
        highMode = 'highshelf';
    } else if (isHighLPFActive(highData)) {
        highMode = 'lowpass';
    }
    const highBypassedLPF = isBandPassBypassed('high', highData);
    const safeInitHighQ = (highQRaw > 40) ? 20 : highQRaw;

    const mapping = [
        { key: 'low', type: lowMode, color: '#ff4d4d', defaultF: 32 }, // 100Hz
        { key: 'lowmid', type: 'peaking', color: '#ffeb3b', defaultF: 60 }, // 500Hz
        { key: 'himid', type: 'peaking', color: '#4caf50', defaultF: 84 }, // 2kHz
        { key: 'high', type: highMode, color: '#2196f3', defaultF: 108 } // 8kHz
    ];

    // Usa os Q seguros (clampeados para o range peaking quando HPF/LPF está OFF)
    const safeQMap = { low: safeInitLowQ, high: safeInitHighQ };
    // Quando o modo era HPF/LPF mas está OFF: force gain=0 (mesmo comportamento do caminho real-time)
    const forceZeroGain = { low: lowBypassedHPF, high: highBypassedLPF };

    mapping.forEach((m, i) => {
        const filter = eqContext.createBiquadFilter();
        const data = chEq[m.key] || {};
        
        filter.type = m.type;
        filter.frequency.value = rawToFreq(data.f !== undefined ? data.f : m.defaultF);

        // Se estiver em modo corte (HPF/LPF), forçamos o Q a 0.707 e gain a 0
        if (m.type.includes('pass')) {
            filter.gain.value = 0;
            filter.Q.value = 0.707;
        } else {
            // Para low e high usa o Q seguro (não usa código de modo >= 41 no peaking)
            const safeQ = safeQMap[m.key] !== undefined ? safeQMap[m.key] : (data.q !== undefined ? data.q : 20);
            filter.Q.value = rawToQ(safeQ !== undefined ? safeQ : 20);
            // Se o modo era HPF/LPF mas está OFF: gain=0, igual ao caminho real-time (filter vinha de HPF com gain=0)
            filter.gain.value = forceZeroGain[m.key] ? 0 : rawToGain(data.g);
        }

        eqBands.push({ filter, color: m.color, id: i, key: m.key });
    });
}

function renderEQ(ch) {
    selectedBandIdx = -1; // Reseta seleção de banda ao abrir novo canal
    initEQEngine(ch); // Inicializa os filtros biquad e preenche eqBands
    socket.emit('requestEqAtt', { channel: ch }); // Reabre sync do ganho ao entrar na tela da mesa

    const state = getChannelStateById(ch) || { eq: {} };
    const isEqOn = state.eq ? !!state.eq.on : false;
    const isPhase = !!state.phase;

    const body = document.querySelector('.ch-modal-body');
    
    // Impede menu de contexto em TODO o corpo do equalizador (incluindo botões e canvas)
    body.addEventListener('contextmenu', (e) => e.preventDefault());
    
    // Atualiza estados nos botões da SIDEBAR
    const sideBtnOn = document.getElementById('sideBtnEQOn');
    if (sideBtnOn) sideBtnOn.classList.toggle('on-active', isEqOn);
    const sideBtnPhase = document.getElementById('sideBtnPhase');
    if (sideBtnPhase) {
        sideBtnPhase.classList.toggle('phase-inv', isPhase);
        sideBtnPhase.classList.toggle('phase-norm', !isPhase);
    }
    body.innerHTML = `
        <div class="eq-container">
            <div class="eq-header">
                <div class="eq-header-row">
                    <button id="headerBtnPhase" class="btn-state eq-header-btn ${isPhase ? 'phase-inv' : 'phase-norm'}" onclick="togglePhase(${ch})">Ø PHASE</button>
                    <button id="headerBtnFlat" class="btn-state eq-header-btn eq-header-btn-flat" onclick="flatEQ(${ch})">FLAT</button>
                    <button id="headerBtnCopy" class="btn-state eq-header-btn eq-header-btn-copy" onclick="copyEQ(${ch})">COPIAR</button>
                    <button id="headerBtnPaste" class="btn-state eq-header-btn ${window.contextClipboard && (window.contextClipboard.type === 'eq' || window.contextClipboard.type === 'full_channel') && (typeof window.contextClipboard.validateTarget === 'function' ? window.contextClipboard.validateTarget() : false) ? 'eq-header-btn-paste-on' : 'eq-header-btn-paste-off'}" ${window.contextClipboard && (window.contextClipboard.type === 'eq' || window.contextClipboard.type === 'full_channel') && (typeof window.contextClipboard.validateTarget === 'function' ? window.contextClipboard.validateTarget() : false) ? '' : 'disabled'} onclick="pasteClipboard(${ch})">COLAR</button>
                    <button id="headerBtnATT" class="btn-state eq-header-btn eq-header-btn-dark" onclick="toggleATTModal(true)">EQ ATT</button>
                    <button id="headerBtnRTA" class="btn-state eq-header-btn ${window.rtaSource && window.rtaSource !== 'none' ? 'eq-header-btn-rta-on' : 'eq-header-btn-rta-off'}" onclick="window.toggleRTAModal()">RTA</button>
                    <button id="headerBtnEQOn" class="btn-state eq-header-btn eq-header-btn-eqon ${isEqOn ? 'on-active' : ''}" onclick="toggleEQ(${ch})">EQ ON</button>
                </div>
            </div>
            <div class="eq-content-wrapper">
                <div class="eq-main-area">
                    <div class="eq-graph-container">
                        <canvas id="eqCanvas"></canvas>
                        <canvas id="rtaCanvas"></canvas>
                        
                        <!-- Balão de ajuste de Q (Aparece ao lado da banda selecionada) -->
                        <div id="eqBubble" onpointerdown="resetBubbleTimer()">
                            <button class="nav-btn eq-bubble-q-btn" onpointerdown="startQNudge(-1)" onpointerup="stopQNudge()" onpointerleave="stopQNudge()" onpointercancel="stopQNudge()">-</button>
                            <span class="eq-bubble-q-label">Q</span>
                            <button class="nav-btn eq-bubble-q-btn eq-bubble-q-btn-plus" onpointerdown="startQNudge(1)" onpointerup="stopQNudge()" onpointerleave="stopQNudge()" onpointercancel="stopQNudge()">+</button>
                        </div>
                    </div>

                    <!-- NOVO: Fader de Frequência Horizontal -->
                    <div id="eqFreqFaderContainer" class="eq-freq-fader-container">
                        <button class="nav-btn eq-nudge-btn" onpointerdown="startFreqNudge(-1)" onpointerup="stopFreqNudge()" onpointerleave="stopFreqNudge()" onpointercancel="stopFreqNudge()">-</button>
                        <input type="range" id="eqFreqFaderInput" class="eq-freq-fader-input" min="0" max="124" step="1" value="72" orient="horizontal" oninput="eqFreqInput(event)">
                        <button class="nav-btn eq-nudge-btn" onpointerdown="startFreqNudge(1)" onpointerup="stopFreqNudge()" onpointerleave="stopFreqNudge()" onpointercancel="stopFreqNudge()">+</button>
                    </div>

                    <div id="eqInfo">
                        Canais 1 e 4: Pressione e segure para HPF/LPF...
                    </div>
                </div>

                <!-- NOVO: Fader de Ganho Lateral (Referência AirFader) -->
                <div id="eqGainFaderContainer" class="eq-fader-container">
                    <button class="nav-btn eq-nudge-btn" onpointerdown="startGainNudge(1)" onpointerup="stopGainNudge()" onpointerleave="stopGainNudge()" onpointercancel="stopGainNudge()">+</button>
                    <div id="eqFaderVal" class="eq-fader-val">+18.0</div>
                    <input type="range" id="eqFaderInput" class="eq-fader-input" min="-180" max="180" step="1" value="0" orient="vertical" oninput="eqGainInput(event)">
                    <div id="eqFaderLabel" class="eq-fader-label">GAIN</div>
                    <button class="nav-btn eq-nudge-btn eq-nudge-btn-lg" onpointerdown="startGainNudge(-1)" onpointerup="stopGainNudge()" onpointerleave="stopGainNudge()" onpointercancel="stopGainNudge()">-</button>
                </div>
            </div>

            <!-- Modal de Contexto para HPF/LPF -->
            <div id="eqContextMenu">
                <p class="eq-context-menu-title">Tipo de Filtro</p>
                <div id="eqModeButtons">
                    <button id="btnModeNormal" class="btn-state eq-mode-btn">NORMAL</button>
                    <button id="btnModeShelf" class="btn-state eq-mode-btn">SHELF</button>
                    <button id="btnModeSpecial" class="btn-state eq-mode-btn">HPF</button>
                </div>
            </div>

            <!-- Modal do Atenuador (EQ ATT) -->
            <div class="modal-overlay styled-eqATTModal" id="eqATTModal">
                <div class="modal-content eq-modal-content">
                <div class="eq-modal-header">
                    <span class="eq-modal-title">Ganho de EQ (ATT)</span>
                    <button onclick="toggleATTModal(false)" class="eq-modal-close">&times;</button>
                </div>
                <div id="eqATTVal" class="eq-att-value">0.0 dB</div>
                <div class="eq-att-slider-row">
                    <button class="nav-btn eq-att-nudge-btn" onpointerdown="startATTNudge(-1)" onpointerup="stopATTNudge()" onpointerleave="stopATTNudge()" onpointercancel="stopATTNudge()">-</button>
                    <input type="range" id="eqATTInput" min="-960" max="120" step="1" value="0" class="eq-att-range" oninput="eqATTInput(event)">
                    <button class="nav-btn eq-att-nudge-btn" onpointerdown="startATTNudge(1)" onpointerup="stopATTNudge()" onpointerleave="stopATTNudge()" onpointercancel="stopATTNudge()">+</button>
                </div>
                <p class="eq-modal-hint">Ajuste o ganho de entrada do equalizador</p>
                <button onclick="resetEQATT()" class="btn-att-reset">RESETAR</button>
                <button onclick="toggleATTModal(false)" class="nav-btn eq-modal-close-btn">FECHAR</button>
                </div>
            </div>
            
            <!-- Modal do RTA -->
            <div class="modal-overlay styled-rtaModal" id="rtaModal">
                <div class="modal-content eq-modal-content">
                <div class="eq-modal-header">
                    <span id="rtaModalTitle" class="eq-modal-title">Fonte do RTA</span>
                    <button onclick="document.getElementById('rtaModal').style.display='none'" class="eq-modal-close">&times;</button>
                </div>
                
                <!-- Step 1: Choose Source Type -->
                <div id="rtaStep1" class="rta-step">
                    <div class="rta-step-block">
                        <div class="rta-field-grid">
                            <div class="rta-field">
                                <label class="rta-field-label">Resolução (FFT)</label>
                                <input type="number" id="rtaFftSize" value="4096" min="256" max="32768" step="256" class="rta-field-input">
                            </div>
                            <div class="rta-field">
                                <label class="rta-field-label">Suavização (%)</label>
                                <input type="number" id="rtaSmoothing" value="90" min="0" max="100" step="1" class="rta-field-input">
                            </div>
                            <div class="rta-field">
                                <label class="rta-field-label">Pico (Segs)</label>
                                <input type="number" id="rtaPeakHoldTime" value="8" min="1" max="20" step="1" class="rta-field-input">
                            </div>
                            <div class="rta-field">
                                <label class="rta-field-label">Queda (vel)</label>
                                <input type="number" id="rtaDecayRate" value="10" min="1" max="100" step="1" class="rta-field-input">
                            </div>
                        </div>
                        <div class="rta-status-row">
                            <span class="rta-status-label">Mostrar Infos (Fonte, Max Sinal)</span>
                            <label class="switch rta-status-switch">
                                <input type="checkbox" id="rtaShowStatus" checked onchange="window.applyRTASettings()">
                                <span class="slider"></span>
                            </label>
                        </div>
                        <button onclick="window.applyRTASettings()" class="nav-btn rta-apply-btn">Aplicar Alterações</button>
                    </div>
                    <button onclick="window.showRtaStep2('local')" class="nav-btn rta-action-btn">Microfone do Dispositivo Atual</button>
                    <button onclick="window.showRtaStep2('server')" class="nav-btn rta-action-btn">Dispositivo do Servidor</button>
                    <button onclick="window.selectRTASource('simulated', 'default_in', parseInt(document.getElementById('rtaFftSize').value) || 4096, parseInt(document.getElementById('rtaSmoothing').value) || 90, parseInt(document.getElementById('rtaPeakHoldTime').value) || 8)" class="nav-btn rta-action-btn-sim">Áudio Simulado (Modo Teste)</button>
                    <button onclick="window.disableRTA()" class="nav-btn rta-action-btn-off">DESATIVAR RTA</button>
                </div>

                <!-- Step 2: Configure and Connect -->
                <div id="rtaStep2" class="rta-step rta-step-hidden">
                    <div class="rta-field">
                        <label id="rtaDeviceLabel" class="rta-field-label">Dispositivo de Áudio</label>
                        <select id="rtaServerDevice" class="rta-field-input">
                            <option value="default_in">Carregando dispositivos...</option>
                        </select>
                    </div>
                    
                    <div class="rta-step-btn-row">
                        <button onclick="window.showRtaStep1()" class="nav-btn rta-step-btn-back">VOLTAR</button>
                        <button onclick="window.connectRTA()" class="nav-btn rta-step-btn-connect">CONECTAR</button>
                    </div>
                </div>
                </div>
            </div>
        </div>
    `;
    
    setupCanvas(ch);
    startEQAnimation();
    updateEQFadersUI();
    
    // Auto-resume do RTA garantido APÓS a tela ter os Canvas prontos
    if (window.resumeRTA && window.rtaSource !== 'none') {
        window.resumeRTA();
    }
}

function setupCanvas(ch) {
    eqCanvas = document.getElementById('eqCanvas');
    if (!eqCanvas) return;
    eqCtx = eqCanvas.getContext('2d');

    const doResize = () => {
        if (!eqCanvas.parentElement) return;
        const rect = eqCanvas.parentElement.getBoundingClientRect();
        eqCanvas.width = rect.width * (window.devicePixelRatio || 1);
        eqCanvas.height = rect.height * (window.devicePixelRatio || 1);
        eqCtx.scale(window.devicePixelRatio || 1, window.devicePixelRatio || 1);
        if (window.redrawEQ) window.redrawEQ();
    };

    const eqResizeObserver = new ResizeObserver(() => {
        doResize();
    });
    if (eqCanvas.parentElement) {
        eqResizeObserver.observe(eqCanvas.parentElement);
    }
    window.addEventListener('resize', doResize);
    window.addEventListener('orientationchange', () => {
        setTimeout(doResize, 100);
        setTimeout(doResize, 300);
        setTimeout(doResize, 600);
    });
    doResize();

    // RTA Canvas setup
    const rtaCanvas = document.getElementById('rtaCanvas');
    if (rtaCanvas) {
        window.rtaCtx = rtaCanvas.getContext('2d');
        const doRtaResize = () => {
            if (!rtaCanvas.parentElement) return;
            const rect = rtaCanvas.parentElement.getBoundingClientRect();
            rtaCanvas.width = rect.width * (window.devicePixelRatio || 1);
            rtaCanvas.height = rect.height * (window.devicePixelRatio || 1);
            window.rtaCtx.scale(window.devicePixelRatio || 1, window.devicePixelRatio || 1);
        };
        const rtaResizeObserver = new ResizeObserver(() => {
            doRtaResize();
        });
        if (rtaCanvas.parentElement) {
            rtaResizeObserver.observe(rtaCanvas.parentElement);
        }
        window.addEventListener('resize', doRtaResize);
        window.addEventListener('orientationchange', () => {
            setTimeout(doRtaResize, 100);
            setTimeout(doRtaResize, 300);
            setTimeout(doRtaResize, 600);
        });
        doRtaResize();
    }

    eqCanvas.addEventListener('pointerdown', onEQDown);
    eqCanvas.addEventListener('pointermove', (e) => onEQMove(e, ch));
    window.addEventListener('pointerup', onEQUp);
    
    // Impede o menu de contexto nativo do Windows/Browsers ao segurar/clicar com botão direito
    eqCanvas.addEventListener('contextmenu', (e) => e.preventDefault());
}

// Mapas Gráficos
function fToX(f, w) {
    return (Math.log10(f) - Math.log10(EQ_MIN_FREQ)) / (Math.log10(EQ_MAX_FREQ) - Math.log10(EQ_MIN_FREQ)) * w;
}
function xToF(x, w) {
    return Math.pow(10, Math.log10(EQ_MIN_FREQ) + (x / w) * (Math.log10(EQ_MAX_FREQ) - Math.log10(EQ_MIN_FREQ)));
}
function gToY(g, h) {
    return h / 2 - (g * (h / 2) / EQ_MAX_GAIN);
}
function yToG(y, h) {
    return (h / 2 - y) * EQ_MAX_GAIN / (h / 2);
}

function onEQDown(e) {
    const rect = eqCanvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    activeBandIdx = -1;
    longPressOccurred = false;
    dragOccurred = false;
    startPos = { x: e.clientX, y: e.clientY };

    eqBands.forEach((b, i) => {
        const bx = fToX(b.filter.frequency.value, rect.width);
        // Usa a mesma posição do ponto que o render (filtros de corte ficam em -12dB)
        const isPassFilter = b.filter.type === 'highpass' || b.filter.type === 'lowpass';
        const by = isPassFilter ? gToY(-12, rect.height) : gToY(b.filter.gain.value, rect.height);
        if (Math.hypot(bx - px, by - py) < 30) {
            activeBandIdx = i;
            selectedBandIdx = i; 
            resetBubbleTimer(); // Mostra o balão ao clicar na banda
            eqCanvas.setPointerCapture(e.pointerId);
            updateQControlsUI(); 
            
            // Inicia Timer de Long Press...

            // Inicia Timer de Long Press para Bandas 1 (0) e 4 (3)
            if (i === 0 || i === 3) {
                longPressTimeout = setTimeout(() => {
                    showEQContextMenu(e.clientX, e.clientY, i);
                    longPressOccurred = true;
                }, 900); // 1.5x mais demorado (600 -> 900)
            }
        }
    });

    // Se clicar em área vazia (fora de qualquer banda), reseta a seleção e esconde o balão
    if (activeBandIdx === -1) {
        selectedBandIdx = -1;
        showBubbleRequest = false; 
        lastTapBandIdx = -1;
    }

    // Detecção de duplo-toque: dois pointerdown na mesma banda, dentro da janela, sem deslocamento
    if (activeBandIdx !== -1) {
        const now = performance.now();
        const dt = now - lastTapTime;
        const dist = Math.hypot(e.clientX - lastTapPos.x, e.clientY - lastTapPos.y);
        if (lastTapBandIdx === activeBandIdx && dt < DBLTAP_MS && dist < 20) {
            // Cancela o long press pendente para não abrir o menu de modo logo em seguida
            if (longPressTimeout) { clearTimeout(longPressTimeout); longPressTimeout = null; }
            resetSingleBandToDefault(activeBandIdx);
            lastTapBandIdx = -1;
        } else {
            lastTapBandIdx = activeBandIdx;
            lastTapTime = now;
            lastTapPos = { x: e.clientX, y: e.clientY };
        }
    }

    updateEQFadersUI();

    // Fecha menu se clicar fora
    document.getElementById('eqContextMenu').style.display = 'none';
}

function showEQContextMenu(x, y, bandIdx) {
    const menu = document.getElementById('eqContextMenu');
    const b = eqBands[bandIdx];
    const isLow = bandIdx === 0;

    // Configura botões
    const btnN = document.getElementById('btnModeNormal');
    const btnS = document.getElementById('btnModeShelf');
    const btnX = document.getElementById('btnModeSpecial');

    btnX.innerText = isLow ? 'HPF' : 'LPF';

    // Highlight atual
    btnN.style.borderColor = (b.filter.type === 'peaking') ? '#007bff' : '#444';
    btnS.style.borderColor = (b.filter.type === 'lowshelf' || b.filter.type === 'highshelf') ? '#007bff' : '#444';
    btnX.style.borderColor = (b.filter.type === 'highpass' || b.filter.type === 'lowpass') ? '#007bff' : '#444';

    btnN.onclick = () => setBandMode(bandIdx, 'peaking');
    btnS.onclick = () => setBandMode(bandIdx, isLow ? 'lowshelf' : 'highshelf');
    btnX.onclick = () => setBandMode(bandIdx, isLow ? 'highpass' : 'lowpass');

    menu.style.left = `${Math.min(window.innerWidth - 130, x - 60)}px`;
    menu.style.top = `${Math.min(window.innerHeight - 150, y - 60)}px`;
    menu.style.display = 'flex';
}

function setBandMode(bandIdx, mode) {
    const b = eqBands[bandIdx];
    const isLow = bandIdx === 0;
    const ch = activeConfigChannel;

    // Atualiza Áudio Local
    b.filter.type = mode;
    if (mode.includes('pass')) b.filter.Q.value = 0.707;

    // Sincroniza com a Mesa
    const prefix = getChannelParamPrefix(ch);
    const hpfOnType = `${prefix}EQ/${isLow ? 'kEQHPFOn' : 'kEQLPFOn'}`; // envia HPF para low, LPF para high
    const qType = `${prefix}EQ/kEQ${isLow ? 'Low' : 'Hi'}Q`;
    
    let qValue = 20; // Default Padrão (Q=1.0)
    let switchOn = 0;

    if (mode === 'peaking') {
        switchOn = 0;
    } else if (mode.includes('shelf')) {
        switchOn = 0; // Shelf não liga o HPF/LPF
        qValue = isLow ? 41 : 42;
    } else {
        switchOn = 1; // Highpass/Lowpass liga o HPF/LPF
        qValue = isLow ? 44 : 43;
    }

    // Persiste no state local para evitar flicker
    const targetState = getChannelStateById(ch);
    if (targetState && !targetState.eq) targetState.eq = { low:{}, high:{} };
    const bandKey = isLow ? 'low' : 'high';
    if (targetState && !targetState.eq[bandKey]) targetState.eq[bandKey] = {};
    if (targetState) {
        targetState.eq[bandKey].q = qValue;
        targetState.eq[bandKey][isLow ? 'hpfOn' : 'lpfOn'] = switchOn;
    }

    // Se for HPF/LPF, o ganho deve ser fixado em 0dB
    if (mode.includes('pass')) {
        b.filter.gain.value = 0;
        if (targetState) targetState.eq[bandKey].g = 0;
        socket.emit('control', { type: `${prefix}EQ/kEQ${isLow?'Low':'Hi'}G`, channel: ch, value: 0 });
    }

    // Envia os comandos para a mesa
    socket.emit('control', { type: qType, channel: ch, value: qValue });
    // Pequeno atraso antes do HPF/LPF - alguns firmwares parecem ignorar mudança de modo
    // quando enviada imediatamente após o Q. Temporalmente inofensivo e facilmente removível.
    setTimeout(() => {
        socket.emit('control', { type: hpfOnType, channel: ch, value: switchOn });
    }, 90);

    document.getElementById('eqContextMenu').style.display = 'none';
    updateQControlsUI();
    updateEQFadersUI();
}

function onEQMove(e, ch) {
    if (activeBandIdx === -1) return;

    // Reduçao de threshold p/ Android não interpretar arrastos de "Fine Tuning" como Long Press.
    const threshold = e.pointerType === 'touch' ? 8 : 4;
    if (!longPressOccurred && Math.hypot(e.clientX - startPos.x, e.clientY - startPos.y) > threshold) {
        if (longPressTimeout) {
            clearTimeout(longPressTimeout);
            longPressTimeout = null;
        }
        // Marca que houve drag real; onEQUp usará isso para decidir se invalida o tap pendente
        dragOccurred = true;
    }

    if (longPressOccurred) return; // Não arrasta se o menu estiver aberto
    const rect = eqCanvas.getBoundingClientRect();
    const px = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    const py = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
    
    const b = eqBands[activeBandIdx];
    const newF = xToF(px, rect.width);
    let newG = Math.max(EQ_MIN_GAIN, Math.min(EQ_MAX_GAIN, yToG(py, rect.height)));
    
    // HPF/LPF não possuem parâmetro de ganho; fixamos em 0dB
    if (b.filter.type === 'highpass' || b.filter.type === 'lowpass') {
        newG = 0;
    }
    
    if (activeBandIdx !== -1) {
        resetBubbleTimer(); // Mantém visível enquanto arrasta
    }
    
    b.filter.frequency.value = newF;
    b.filter.gain.value = newG;

    // Envio para mesa
    const rawF = Math.round(freqToRaw(newF));
    const rawG = Math.round(gainToRaw(newG));
    
    const labelMap = { 'low': 'Low', 'lowmid': 'LowMid', 'himid': 'HiMid', 'high': 'Hi' };
    const label = labelMap[b.key] || 'Low';
    
    // ATUALIZAÇÃO DO ESTADO LOCAL (MEMÓRIA)
    const chState = getChannelStateById(ch);
    if (chState && chState.eq && chState.eq[b.key]) {
        chState.eq[b.key].f = rawF;
        chState.eq[b.key].g = rawG;
    }

    const prefix = getChannelParamPrefix(ch);
    ensurePeakingQIfBypassed(ch, chState, b, label, prefix);
    socket.emit('control', { type: `${prefix}EQ/kEQ${label}F`, channel: ch, value: rawF });
    socket.emit('control', { type: `${prefix}EQ/kEQ${label}G`, channel: ch, value: rawG });

    updateEQFadersUI();

    document.getElementById('eqInfo').innerText = `${label.toUpperCase()}: ${Math.round(newF)}Hz | ${newG.toFixed(1)}dB`;
}

function onEQUp() { 
    activeBandIdx = -1; // Para de arrastar imediatamente ao soltar
    if (longPressTimeout) clearTimeout(longPressTimeout);
    // Só invalida o tap pendente se o usuário realmente arrastou a banda;
    // caso contrário, mantém o tap válido para detectar o duplo-toque.
    if (dragOccurred) lastTapBandIdx = -1;
    dragOccurred = false;
}

window.updateEQParam = function(type, val, mode = null, ch = null) {
    const targetCh = ch !== null ? ch : activeConfigChannel;
    
    // 1. SALVAR NO ESTADO LOCAL (MEMÓRIA) - SEMPRE, MESMO SE UI ESTIVER FECHADA
    const chState = getChannelStateById(targetCh);
    if (!chState) return;
    if (!chState.eq) chState.eq = { on: false };
    if (!chState.eq.low) chState.eq.low = { f:32, g:0, q:20, hpfOn:0 };
    if (!chState.eq.lowmid) chState.eq.lowmid = { f:60, g:0, q:20 };
    if (!chState.eq.himid) chState.eq.himid = { f:84, g:0, q:20 };
    if (!chState.eq.high) chState.eq.high = { f:108, g:0, q:20, lpfOn:0 };

    if (type.includes('kEQHPFOn')) chState.eq.low.hpfOn = val;
    if (type.includes('kEQLPFOn')) chState.eq.high.lpfOn = val;
    if (type.endsWith('kEQOn')) chState.eq.on = (val === 1 || val === true);
    
    // ATENÇÃO: o regex deve cobrir TODOS os prefixos (kInput, kAUX, kBus, kStereo)
    // Se ficar hardcoded em kInputEQ, os canais Out (Bus/Mix) nunca sincronizam no gráfico.
    const parts = type.match(/^k(?:Input|AUX|Bus|Stereo)EQ\/kEQ(Low|LowMid|HiMid|Hi)(F|G|Q)/);
    if (parts) {
        // Normaliza a chave para o estado: Hi -> high, HiMid -> himid
        const bLabel = parts[1];
        const bandKey = bLabel === 'Hi' ? 'high' : bLabel.toLowerCase();
        const paramKey = parts[2].toLowerCase();
        
        if (!chState.eq[bandKey]) chState.eq[bandKey] = {};
        chState.eq[bandKey][paramKey] = val;
    }
    
    // ATUALIZAR UI APENAS SE O CANAL FOR O ATIVO
    const isTargetActive = (targetCh === activeConfigChannel) ||
        ((targetCh === 52 || targetCh === 'master') && (activeConfigChannel === 52 || activeConfigChannel === 'master'));
    if (!isTargetActive) return;

    if (type.endsWith('kEQOn')) {
        const sideBtnOn = document.getElementById('sideBtnEQOn');
        if (sideBtnOn) sideBtnOn.classList.toggle('on-active', chState.eq.on);
    }

    if (!eqCanvas || !eqBands.length) return;

    if (mode) {
        let bIdx = -1;
        if (type.includes('HPF') || (type.includes('Low') && !type.includes('Mid'))) bIdx = 0;
        if (type.includes('LPF') || (type.includes('Hi') && !type.includes('Mid'))) bIdx = 3;
        if (bIdx !== -1 && eqBands[bIdx]) {
            eqBands[bIdx].filter.type = mode;
            const key = bIdx === 0 ? 'lowMode' : 'highMode';
            chState.eq[key] = mode;
        }
    }

    const eq = chState.eq;
    
    // Sincroniza Tipos de Filtro na UI
    let lMode = 'peaking';
    const lqRaw = sysexToVal(eq.low?.q);
    
    if (lqRaw === 41) {
        lMode = 'lowshelf';
    } else if (isLowHPFActive(eq.low)) {
        lMode = 'highpass';
    }
    const lBypassedHPF = isBandPassBypassed('low', eq.low);

    if (eqBands[0]) {
        eqBands[0].filter.type = lMode;
        if (lMode === 'peaking') {
            const safeLQ = (lqRaw > 40) ? 20 : (lqRaw ?? 20);
            eqBands[0].filter.Q.value = rawToQ(safeLQ);
            if (lBypassedHPF) {
                eqBands[0].filter.gain.value = 0;
            } else if (eq.low?.g !== undefined) {
                eqBands[0].filter.gain.value = rawToGain(eq.low.g);
            }
        }
    }

    let hMode = 'peaking';
    const highBand = eq.high || eq.hi;
    const hqRaw = sysexToVal(highBand?.q);
    
    if (hqRaw === 41 || hqRaw === 42) {
        hMode = 'highshelf';
    } else if (isHighLPFActive(highBand)) {
        hMode = 'lowpass';
    }
    const hBypassedLPF = isBandPassBypassed('high', highBand);

    if (eqBands[3]) {
        eqBands[3].filter.type = hMode;
        if (hMode === 'peaking') {
            const safeHQ = (hqRaw > 40) ? 20 : (hqRaw ?? 20);
            eqBands[3].filter.Q.value = rawToQ(safeHQ);
            if (hBypassedLPF) {
                eqBands[3].filter.gain.value = 0;
            } else if (highBand?.g !== undefined) {
                eqBands[3].filter.gain.value = rawToGain(highBand.g);
            }
        }
    }

    // Sincroniza Valores no Gráfico
    if (parts) {
        // Normaliza: 'hi' -> 'high', 'himid' -> 'himid'
        const lookupKey = parts[1].toLowerCase() === 'hi' ? 'high' : parts[1].toLowerCase();
        const b = eqBands.find(x => x.key === lookupKey);
        if (b) {
            const label = parts[1].toUpperCase() === 'HI' ? 'HIGH' : parts[1].toUpperCase();
            const isBypassedPass = (lookupKey === 'low' && lBypassedHPF) || (lookupKey === 'high' && hBypassedLPF);
            if (parts[2] === 'F') b.filter.frequency.value = rawToFreq(val);
            if (parts[2] === 'G') b.filter.gain.value = (b.filter.type.includes('pass') || isBypassedPass) ? 0 : rawToGain(val);
            if (b.filter.type.includes('pass')) {
                b.filter.Q.value = 0.707;
                b.filter.gain.value = 0;
            } else if (parts[2] === 'Q') {
                // Só aplica Q se estiver dentro do range peaking (ignora códigos de modo)
                const safeVal = (val > 40) ? 20 : val;
                b.filter.Q.value = rawToQ(safeVal);
            }

            const info = document.getElementById('eqInfo');
            if (info) info.innerText = `${label}: ${Math.round(b.filter.frequency.value)}Hz | ${b.filter.type.includes('pass') ? '0.0' : b.filter.gain.value.toFixed(1)}dB`;
        }
    }
    // Garantia extra global anti-ombro (sempre executada)
    if (eqBands[0] && eqBands[0].filter.type.includes('pass')) { 
        eqBands[0].filter.Q.value = 0.707; 
        eqBands[0].filter.gain.value = 0; 
    }
    if (eqBands[3] && eqBands[3].filter.type.includes('pass')) { 
        eqBands[3].filter.Q.value = 0.707;
        eqBands[3].filter.gain.value = 0;
    }
    
    // A animação em loop iniciada no renderEQ/startEQAnimation 
    // vai atualizar o gráfico automaticamente a 60fps refletindo os filtros novos.
    updateEQFadersUI();
}

window.startEQAnimation = function() {
    if (eqAnimationId) cancelAnimationFrame(eqAnimationId);
    const run = () => {
        if (!eqCanvas || !eqCtx) return;
        const w = eqCanvas.width / (window.devicePixelRatio || 1);
        const h = eqCanvas.height / (window.devicePixelRatio || 1);
        
        // O fundo do eqCanvas agora deve ser transparente para mostrar o rtaCanvas atrás
        eqCtx.clearRect(0, 0, w, h);
        
        // --- TEXTO MODO OFFLINE (MARCA D'ÁGUA) ---
        if (document.body.classList.contains('is-offline')) {
            eqCtx.fillStyle = 'rgba(255, 255, 255, 0.05)';
            eqCtx.font = 'bold 36px Inter, sans-serif';
            eqCtx.textAlign = 'center';
            
            if (w < 500) {
                // Quebra em duas linhas para telas estreitas
                eqCtx.fillText('MESA NÃO', w / 2, h * 0.25 - 20);
                eqCtx.fillText('CONECTADA', w / 2, h * 0.25 + 20);
            } else {
                // Linha única para telas largas
                eqCtx.fillText('MESA NÃO CONECTADA', w / 2, h * 0.25);
            }
        }
        
        // GRID
        eqCtx.strokeStyle = '#222';
        eqCtx.lineWidth = 1;
        eqCtx.beginPath();
        [50, 100, 200, 500, 1000, 2000, 5000, 10000].forEach(f => {
            const x = fToX(f, w);
            eqCtx.moveTo(x, 0); eqCtx.lineTo(x, h);
        });
        [-12, -6, 0, 6, 12].forEach(g => {
            const y = gToY(g, h);
            eqCtx.moveTo(0, y); eqCtx.lineTo(w, y);
        });
        eqCtx.stroke();

        // Linha Zero
        eqCtx.strokeStyle = '#333';
        eqCtx.beginPath();
        eqCtx.moveTo(0, h/2); eqCtx.lineTo(w, h/2);
        eqCtx.stroke();

        // MATH CURVE
        const steps = Math.min(w, 400); // Otimizado
        const fArr = new Float32Array(steps);
        for(let i=0; i<steps; i++) fArr[i] = xToF((i/steps)*w, w);
        const tMag = new Float32Array(steps).fill(1.0);
        const mOut = new Float32Array(steps);
        const pOut = new Float32Array(steps);

        eqBands.forEach(b => {
            b.filter.getFrequencyResponse(fArr, mOut, pOut);
            for(let i=0; i<steps; i++) tMag[i] *= mOut[i];
        });

        // CURVE PATH
        eqCtx.beginPath();
        eqCtx.moveTo(0, h/2);
        for(let i=0; i<steps; i++) {
            const val = tMag[i];
            if (isNaN(val) || val <= 0) continue;
            const db = 20 * Math.log10(val);
            const y = gToY(db, h);
            if (isNaN(y)) continue;
            eqCtx.lineTo((i/steps)*w, y);
        }
        eqCtx.lineTo(w, h/2);
        
        const g = eqCtx.createLinearGradient(0,0,0,h);
        g.addColorStop(0, 'rgba(0,150,255,0.1)');
        g.addColorStop(0.5, 'rgba(0,100,255,0.4)');
        g.addColorStop(1, 'rgba(0,50,255,0.1)');
        eqCtx.fillStyle = g;
        eqCtx.fill();
        
        eqCtx.strokeStyle = '#5cacee';
        eqCtx.lineWidth = 2;
        eqCtx.stroke();

        const bubble = document.getElementById('eqBubble');
        eqBands.forEach((b, i) => {
            const bx = fToX(b.filter.frequency.value, w);
            // Para filtros de corte (HPF/LPF), posiciona o ponto em -12dB na frequência de corte
            // (visualmente sobre a curva descendente), não no centro (gain=0)
            const isPassFilter = b.filter.type === 'highpass' || b.filter.type === 'lowpass';
            const by = isPassFilter ? gToY(-12, h) : gToY(b.filter.gain.value, h);
            
            // Halo de seleção
            eqCtx.beginPath();
            eqCtx.arc(bx, by, 12, 0, Math.PI*2);
            eqCtx.fillStyle = (i === selectedBandIdx) ? 'rgba(255,255,255,0.3)' : 'rgba(255,255,255,0.1)';
            eqCtx.fill();
            
            // Texto da Frequência Real-Time
            eqCtx.fillStyle = '#fff';
            eqCtx.font = 'bold 10px Inter, sans-serif';
            eqCtx.textAlign = 'center';
            const fText = b.filter.frequency.value >= 1000 
                ? (b.filter.frequency.value/1000).toFixed(2) + 'k' 
                : Math.round(b.filter.frequency.value) + 'Hz';
            eqCtx.fillText(fText, bx, by - 18);

            // Ponto da Banda
            eqCtx.beginPath();
            eqCtx.arc(bx, by, 5, 0, Math.PI*2);
            eqCtx.fillStyle = b.color;
            eqCtx.fill();
            
            eqCtx.strokeStyle = (i === selectedBandIdx) ? '#fff' : 'rgba(255,255,255,0.5)';
            eqCtx.lineWidth = (i === selectedBandIdx) ? 2 : 1;
            eqCtx.stroke();

            // Sincroniza posição do Balão de Q se a banda estiver selecionada
            if (i === selectedBandIdx && bubble) {
                // Só exibe se houver request ativo (após toque/clique e antes de 4 segundos)
                if (showBubbleRequest) {
                    bubble.style.display = 'flex';
                    bubble.style.left = `${bx}px`;
                    bubble.style.top = `${by}px`;
                    
                    // Inverte posição se estiver muito na direita
                    if (bx > w * 0.7) {
                        bubble.style.transform = 'translate(calc(-100% - 15px), -50%)';
                    } else {
                        bubble.style.transform = 'translate(15px, -50%)';
                    }
                    
                    // Esconder COMPLETAMENTE se o filtro for fixo (HPF/LPF/Shelf)
                    const isFixed = b.filter.type !== 'peaking';
                    if (isFixed) {
                        bubble.style.display = 'none';
                    } else {
                        bubble.style.display = 'flex';
                        bubble.style.opacity = '1';
                        bubble.style.pointerEvents = 'auto';
                    }
                } else {
                    bubble.style.display = 'none';
                }
            }
        });

        if (bubble && selectedBandIdx === -1) {
            bubble.style.display = 'none';
        }

        eqAnimationId = requestAnimationFrame(run);
    };
    run();
};

function stopEQAnimation() {
    if (eqAnimationId) cancelAnimationFrame(eqAnimationId);
    eqAnimationId = null;
    window.pauseRTA(); // Pausa o RTA
}


window.resetBubbleTimer = function() {
    if (bubbleHideTimer) clearTimeout(bubbleHideTimer);
    showBubbleRequest = true;
    bubbleHideTimer = setTimeout(() => {
        showBubbleRequest = false;
    }, 4000); // 4 segundos de inatividade
};

window.toggleEQ = function(ch) {
    const state = getChannelStateById(ch);
    if (!state) return;
    const nextOn = !state.eq.on;
    state.eq.on = nextOn;
    
    const prefix = getChannelParamPrefix(ch);
    socket.emit('control', { type: `${prefix}EQ/kEQOn`, channel: ch, value: nextOn ? 1 : 0 });
    
    const btn = document.getElementById('headerBtnEQOn');
    if (btn) {
        btn.classList.toggle('on-active', nextOn);
    }
}

// Reversão: Funcionalidade de Copia e Cola removida conforme solicitado pelo usuário para restaurar a estabilidade.

window.togglePhase = function(ch) {
    const s = getChannelStateById(ch);
    if (!s) return;
    s.phase = !s.phase;
    const btn = document.getElementById('sideBtnPhase');
    if (btn) {
        btn.classList.toggle('phase-inv', s.phase);
        btn.classList.toggle('phase-norm', !s.phase);
    }
    const hBtn = document.getElementById('headerBtnPhase');
    if (hBtn) {
        hBtn.classList.toggle('phase-inv', s.phase);
        hBtn.classList.toggle('phase-norm', !s.phase);
    }
    const prefix = getChannelParamPrefix(ch);
    socket.emit('control', { type: `${prefix}Phase/kPhase`, channel: ch, value: s.phase ? 1 : 0 });
}

const DEFAULT_EQ_FREQ = { low: 36, lowmid: 72, himid: 96, high: 112 };

// Reseta uma única banda do EQ para o estado default (referência: lógica do botão FLAT).
// Regras:
//  - LowMid / HiMid: sempre freq default + gain 0 + Q=20 (são sempre peaking).
//  - Low / High com HPF/LPF OFF: freq default + gain 0 + Q=20 + modo peaking + HPF/LPF=0.
//  - Low / High com HPF/LPF ON: apenas freq default + gain 0; modo/Q/HPF/LPF permanecem como estão.
function resetSingleBandToDefault(bandIdx) {
    const b = eqBands[bandIdx];
    if (!b) return;
    const ch = activeConfigChannel;
    if (ch === null || ch === undefined) return;

    const labelMap = { 'low': 'Low', 'lowmid': 'LowMid', 'himid': 'HiMid', 'high': 'Hi' };
    const label = labelMap[b.key] || 'Low';
    const defaultF = DEFAULT_EQ_FREQ[b.key];
    const isLowOrHigh = (b.key === 'low' || b.key === 'high');
    const prefix = getChannelParamPrefix(ch);

    // Estado local
    const chState = getChannelStateById(ch);
    if (!chState) return;
    if (!chState.eq) chState.eq = {};
    if (!chState.eq[b.key]) chState.eq[b.key] = {};

    // Verifica se HPF/LPF está ligado (Low/High) — nesse caso, só reseta freq + gain
    const passFilterActive = (b.key === 'low'  && isLowHPFActive(chState.eq.low)) ||
                              (b.key === 'high' && isHighLPFActive(chState.eq.high || chState.eq.hi));

    // Frequência: sempre reseta
    socket.emit('control', { type: `${prefix}EQ/kEQ${label}F`, channel: ch, value: defaultF });
    chState.eq[b.key].f = defaultF;

    // Ganho: sempre vai para 0
    socket.emit('control', { type: `${prefix}EQ/kEQ${label}G`, channel: ch, value: 0 });
    chState.eq[b.key].g = 0;

    // Q e modo: apenas se NÃO houver HPF/LPF ativo
    if (!passFilterActive) {
        if (isLowOrHigh) {
            socket.emit('control', { type: `${prefix}EQ/kEQ${label}Q`, channel: ch, value: 20 });
            const hpfType = `${prefix}EQ/kEQ${b.key === 'low' ? 'HPFOn' : 'LPFOn'}`;
            socket.emit('control', { type: hpfType, channel: ch, value: 0 });
            chState.eq[b.key].q = 20;
            if (b.key === 'low')  chState.eq[b.key].hpfOn = 0;
            if (b.key === 'high') chState.eq[b.key].lpfOn = 0;
        } else {
            // LowMid/HiMid: força Q default
            socket.emit('control', { type: `${prefix}EQ/kEQ${label}Q`, channel: ch, value: 20 });
            chState.eq[b.key].q = 20;
        }
    }

    // Atualiza o filtro Biquad local para refletir o reset
    if (passFilterActive) {
        // HPF/LPF permanece: garante Q fixo e gain 0 no filtro local
        b.filter.frequency.value = rawToFreq(defaultF);
        b.filter.gain.value = 0;
        b.filter.Q.value = 0.707;
    } else {
        b.filter.frequency.value = rawToFreq(defaultF);
        b.filter.gain.value = 0;
        b.filter.Q.value = rawToQ(20);
        if (isLowOrHigh) {
            b.filter.type = 'peaking';
        }
    }
}

window.flatEQ = function(ch) {
    const prefix = getChannelParamPrefix(ch);
    const chState = getChannelStateById(ch);
    const skipHpfLpf = window.eqFlatSkipHpfLpf === true;

    const isLowHpf   = skipHpfLpf && isLowHPFActive(chState?.eq?.low);
    const isHighLpf  = skipHpfLpf && isHighLPFActive(chState?.eq?.high || chState?.eq?.hi);
    const resetLow   = !skipHpfLpf || !isLowHpf;
    const resetHigh  = !skipHpfLpf || !isHighLpf;

    console.log('[FLAT] skip=%s lowHpf=%s highLpf=%s resetLow=%s resetHigh=%s',
        skipHpfLpf, isLowHpf, isHighLpf, resetLow, resetHigh);

    const cmds = [
        { type: `${prefix}EQ/kEQLowG`,     value: 0 },
        { type: `${prefix}EQ/kEQLowMidG`,  value: 0 },
        { type: `${prefix}EQ/kEQHiMidG`,   value: 0 },
        { type: `${prefix}EQ/kEQHiG`,      value: 0 },
    ];

    // LowMid e HiMid sempre resetam frequência
    const freqCmds = [
        { type: `${prefix}EQ/kEQLowMidF`, value: DEFAULT_EQ_FREQ.lowmid },
        { type: `${prefix}EQ/kEQHiMidF`,  value: DEFAULT_EQ_FREQ.himid },
    ];
    if (resetLow)  freqCmds.unshift({ type: `${prefix}EQ/kEQLowF`, value: DEFAULT_EQ_FREQ.low });
    if (resetHigh) freqCmds.push(   { type: `${prefix}EQ/kEQHiF`,  value: DEFAULT_EQ_FREQ.high });
    cmds.push(...freqCmds);

    if (resetLow) {
        cmds.unshift(
            { type: `${prefix}EQ/kEQHPFOn`, value: 0 },
            { type: `${prefix}EQ/kEQLowQ`,  value: 20 },
        );
    }
    if (resetHigh) {
        cmds.push(
            { type: `${prefix}EQ/kEQLPFOn`, value: 0 },
            { type: `${prefix}EQ/kEQHiQ`,   value: 20 },
        );
    }

    cmds.forEach((cmd, idx) => {
        setTimeout(() => {
            socket.emit('control', { type: cmd.type, channel: ch, value: cmd.value });
        }, idx * 30);
    });

    const bandMap = {
        low:    { defaultF: DEFAULT_EQ_FREQ.low,    skip: !resetLow  },
        lowmid: { defaultF: DEFAULT_EQ_FREQ.lowmid, skip: false       },
        himid:  { defaultF: DEFAULT_EQ_FREQ.himid,  skip: false       },
        high:   { defaultF: DEFAULT_EQ_FREQ.high,   skip: !resetHigh },
    };
    Object.entries(bandMap).forEach(([key, { defaultF, skip }]) => {
        const band = eqBands.find(x => x.key === key);
        if (band) {
            if (!skip) {
                band.filter.frequency.value = rawToFreq(defaultF);
                if (key === 'low' || key === 'high') {
                    band.filter.type = 'peaking';
                    band.filter.Q.value = rawToQ(20);
                }
            }
            band.filter.gain.value = 0;
        }
        if (chState && chState.eq && chState.eq[key]) {
            if (!skip) chState.eq[key].f = defaultF;
            chState.eq[key].g = 0;
            if (!skip) {
                if (key === 'low')  { chState.eq[key].hpfOn = 0; chState.eq[key].q = 20; }
                if (key === 'high') { chState.eq[key].lpfOn = 0; chState.eq[key].q = 20; }
            }
        }
    });
}


function updatePhaseUI(ch, val) {
    if (activeConfigChannel !== ch) return;
    const hBtn = document.getElementById('headerBtnPhase');
    if (hBtn) {
        hBtn.classList.toggle('phase-inv', !!val);
        hBtn.classList.toggle('phase-norm', !val);
    }
}

// Lógica de Nudge para o fator Q
// Sessões de nudge do EQ: watchdog de 10 s + interrupção global (pointerup/blur/
// visibility/disconnect/initUI) via NudgeGuard, sem duplicar timer em cada função.
let _eqNudgeSessions = {};
function _armEqNudge(key, stopFn) {
    if (typeof window !== 'undefined' && window.NudgeGuard && typeof window.NudgeGuard.createAutoRepeat === 'function') {
        _eqNudgeSessions[key] = window.NudgeGuard.createAutoRepeat({ stop: stopFn, maxMs: 10000 });
        _eqNudgeSessions[key].arm();
    }
}
function _disarmEqNudge(key) {
    const session = _eqNudgeSessions[key];
    if (!session) return;
    session.disarm();
    delete _eqNudgeSessions[key];
}

let qNudgeInterval = null;
window.startQNudge = function(dir) {
    stopQNudge();
    nudgeQ(dir);
    qNudgeInterval = setInterval(() => nudgeQ(dir), 100);
    _armEqNudge('q', window.stopQNudge);
};

window.stopQNudge = function() {
    if (qNudgeInterval) clearInterval(qNudgeInterval);
    qNudgeInterval = null;
    _disarmEqNudge('q');
};

function nudgeQ(dir) {
    if (selectedBandIdx === -1) return;
    const ch = activeConfigChannel;
    const b = eqBands[selectedBandIdx];
    
    // Na 01V96, apenas o modo PEAKING (Normal) permite ajuste de Q
    if (b.filter.type !== 'peaking') return;
    
    const state = getChannelStateById(ch);
    const chEq = state ? state.eq : null;
    if (!chEq || !chEq[b.key]) return;

    let v = sysexToVal(chEq[b.key].q);
    if (v > 40) v = 20; // Sai de código de modo (ex: HPF/LPF desligado) a partir do Q padrão
    // Invertido: + aumenta v (diminui Q linear = alarga), - diminui v (aumenta Q linear = afina)
    v += (dir * 1); 
    if (v < 0) v = 0;
    if (v > 40) v = 40; // Limite do modo Peaking
    
    const labelMap = { 'low': 'Low', 'lowmid': 'LowMid', 'himid': 'HiMid', 'high': 'Hi' };
    const label = labelMap[b.key] || 'Low';
    
    // Salva o valor no state local (como número para consistência)
    chEq[b.key].q = v;
    
    if (b.filter) b.filter.Q.value = rawToQ(v);
    const prefix = getChannelParamPrefix(ch);
    socket.emit('control', { type: `${prefix}EQ/kEQ${label}Q`, channel: ch, value: v });
}

function updateQControlsUI() {
    // Agora o controle de Q é feito via balão contextual posicionado pelo run()
}

// NUDGE FREQUENCY
let freqNudgeInterval = null;
window.startFreqNudge = function(dir) {
    stopFreqNudge();
    nudgeFreq(dir);
    // Reduzido o intervalo (de 100 para 250ms) para ficar menos agressivo
    freqNudgeInterval = setInterval(() => nudgeFreq(dir), 250);
    _armEqNudge('freq', window.stopFreqNudge);
};
window.stopFreqNudge = function() {
    if (freqNudgeInterval) clearInterval(freqNudgeInterval);
    freqNudgeInterval = null;
    _disarmEqNudge('freq');
};
function nudgeFreq(dir) {
    if (selectedBandIdx === -1) return;
    const ch = activeConfigChannel;
    const b = eqBands[selectedBandIdx];
    const state = getChannelStateById(ch);
    const chEq = state ? state.eq : null;
    if (!chEq || !chEq[b.key]) return;

    let v = sysexToVal(chEq[b.key].f);
    v += dir;
    if (v < 0) v = 0;
    if (v > 124) v = 124;

    chEq[b.key].f = v;
    const newF = rawToFreq(v);
    if (b.filter) b.filter.frequency.value = newF;

    const labelMap = { 'low': 'Low', 'lowmid': 'LowMid', 'himid': 'HiMid', 'high': 'Hi' };
    const label = labelMap[b.key] || 'Low';
    const prefix = getChannelParamPrefix(ch);
    socket.emit('control', { type: `${prefix}EQ/kEQ${label}F`, channel: ch, value: v });
    
    const fader = document.getElementById('eqFreqFaderInput');
    if (fader) fader.value = v;
    
    const info = document.getElementById('eqInfo');
    if (info) {
        const g = b.filter.gain.value;
        info.innerText = `${label.toUpperCase()}: ${Math.round(newF)}Hz | ${g.toFixed(1)}dB`;
    }
}

// NUDGE GAIN
let gainNudgeInterval = null;
window.startGainNudge = function(dir) {
    stopGainNudge();
    nudgeGain(dir);
    gainNudgeInterval = setInterval(() => nudgeGain(dir), 100);
    _armEqNudge('gain', window.stopGainNudge);
};
window.stopGainNudge = function() {
    if (gainNudgeInterval) clearInterval(gainNudgeInterval);
    gainNudgeInterval = null;
    _disarmEqNudge('gain');
};
function nudgeGain(dir) {
    if (selectedBandIdx === -1) return;
    const ch = activeConfigChannel;
    const b = eqBands[selectedBandIdx];
    if (b.filter.type === 'highpass' || b.filter.type === 'lowpass') return;

    const state = getChannelStateById(ch);
    const chEq = state ? state.eq : null;
    if (!chEq || !chEq[b.key]) return;

    let v = sysexToVal(chEq[b.key].g);
    v += (dir * 1); // 0.1dB por clique
    if (v < -180) v = -180;
    if (v > 180) v = 180;

    chEq[b.key].g = v;
    const newG = v / 10;
    if (b.filter) b.filter.gain.value = newG;

    const labelMap = { 'low': 'Low', 'lowmid': 'LowMid', 'himid': 'HiMid', 'high': 'Hi' };
    const label = labelMap[b.key] || 'Low';
    const prefix = getChannelParamPrefix(ch);
    ensurePeakingQIfBypassed(ch, state, b, label, prefix);
    socket.emit('control', { type: `${prefix}EQ/kEQ${label}G`, channel: ch, value: v });
    
    const fader = document.getElementById('eqFaderInput');
    if (fader) fader.value = v;

    const valEl = document.getElementById('eqFaderVal');
    if (valEl) valEl.innerText = (newG >= 0 ? '+' : '') + newG.toFixed(1);
    
    const info = document.getElementById('eqInfo');
    if (info) {
        const f = b.filter.frequency.value;
        info.innerText = `${label.toUpperCase()}: ${Math.round(f)}Hz | ${newG.toFixed(1)}dB`;
    }
}

window.eqGainInput = function(e) {
    if (!appReady) return;
    if (selectedBandIdx === -1) return;
    const ch = activeConfigChannel;
    const b = eqBands[selectedBandIdx];
    
    // Filtros de corte (HPF/LPF) não têm ganho
    if (b.filter.type === 'highpass' || b.filter.type === 'lowpass') return;

    const rawG = parseInt(e.target.value);
    const newG = rawG / 10;
    
    // Atualiza Áudio Local
    b.filter.gain.value = newG;
    
    // Atualiza Estado Local
    const chState = getChannelStateById(ch);
    if (chState && chState.eq && chState.eq[b.key]) {
        chState.eq[b.key].g = rawG;
    }

    // Envia para mesa
    const prefix = getChannelParamPrefix(ch);
    const labelMap = { 'low': 'Low', 'lowmid': 'LowMid', 'himid': 'HiMid', 'high': 'Hi' };
    const label = labelMap[b.key] || 'Low';
    ensurePeakingQIfBypassed(ch, chState, b, label, prefix);
    socket.emit('control', { type: `${prefix}EQ/kEQ${label}G`, channel: ch, value: rawG });
    
    // Atualiza Texto do Valor no Fader
    const valEl = document.getElementById('eqFaderVal');
    if (valEl) valEl.innerText = (newG >= 0 ? '+' : '') + newG.toFixed(1);
    
    // Atualiza a barra de info
    const info = document.getElementById('eqInfo');
    if (info) info.innerText = `${label.toUpperCase()}: ${Math.round(b.filter.frequency.value)}Hz | ${newG.toFixed(1)}dB`;
};

window.eqFreqInput = function(e) {
    if (!appReady) return;
    if (selectedBandIdx === -1) return;
    const ch = activeConfigChannel;
    const b = eqBands[selectedBandIdx];
    
    const rawF = parseInt(e.target.value);
    const newF = rawToFreq(rawF);
    
    // Atualiza Áudio Local
    b.filter.frequency.value = newF;
    
    // Atualiza Estado Local
    const chState = getChannelStateById(ch);
    if (chState && chState.eq && chState.eq[b.key]) {
        chState.eq[b.key].f = rawF;
    }

    // Envia para mesa
    const prefix = getChannelParamPrefix(ch);
    const labelMap = { 'low': 'Low', 'lowmid': 'LowMid', 'himid': 'HiMid', 'high': 'Hi' };
    const label = labelMap[b.key] || 'Low';
    socket.emit('control', { type: `${prefix}EQ/kEQ${label}F`, channel: ch, value: rawF });
    
    // Atualiza a barra de info
    const info = document.getElementById('eqInfo');
    if (info) {
        const g = b.filter.gain.value;
        info.innerText = `${label.toUpperCase()}: ${Math.round(newF)}Hz | ${g.toFixed(1)}dB`;
    }
};

// NUDGE EQ ATT
let attNudgeInterval = null;
window.startATTNudge = function(dir) {
    stopATTNudge();
    nudgeATT(dir);
    attNudgeInterval = setInterval(() => nudgeATT(dir), 100);
    _armEqNudge('att', window.stopATTNudge);
};
window.stopATTNudge = function() {
    if (attNudgeInterval) clearInterval(attNudgeInterval);
    attNudgeInterval = null;
    _disarmEqNudge('att');
};
function nudgeATT(dir) {
    const ch = activeConfigChannel;
    const state = getChannelStateById(ch);
    if (!state) return;

    let v = state.att !== undefined ? state.att : (state.eq && state.eq.att !== undefined ? state.eq.att : 0);
    v = sysexToVal(v) + (dir * 1); // 0.1dB por clique

    if (v < -960) v = -960; // -96.0 dB
    if (v > 120) v = 120; // +12.0 dB

    state.att = v;
    if (state.eq) state.eq.att = v;
    const attPrefix = getChannelParamPrefix(ch);
    socket.emit('control', { type: `${attPrefix}Attenuator/kAtt`, channel: ch, value: v });

    const fader = document.getElementById('eqATTInput');
    if (fader) fader.value = v;

    const valEl = document.getElementById('eqATTVal');
    if (valEl) {
        const db = v / 10;
        valEl.innerText = (db >= 0 ? '+' : '') + db.toFixed(1) + ' dB';
    }
}

window.updateEQFadersUI = function() {
    // 1. Ganho (Fader Vertical)
    const container = document.getElementById('eqGainFaderContainer');
    const fader = document.getElementById('eqFaderInput');
    const valEl = document.getElementById('eqFaderVal');
    const labelEl = document.getElementById('eqFaderLabel');
    
    // 2. Frequência (Fader Horizontal)
    const freqContainer = document.getElementById('eqFreqFaderContainer');
    const freqFader = document.getElementById('eqFreqFaderInput');

    if (!container || !fader || !freqContainer || !freqFader) return;

    if (selectedBandIdx === -1) {
        // Reset Ganho
        container.style.opacity = '0.3';
        container.style.pointerEvents = 'none';
        if (labelEl) labelEl.innerText = 'GAIN';
        if (valEl) valEl.innerText = '+0.0';
        fader.value = 0;

        // Reset Frequência
        freqContainer.style.opacity = '0.3';
        freqContainer.style.pointerEvents = 'none';
        freqFader.value = 72; // 1kHz default
        return;
    }

    const b = eqBands[selectedBandIdx];
    
    // Ganho
    const isFixed = b.filter.type === 'highpass' || b.filter.type === 'lowpass';
    if (isFixed) {
        container.style.opacity = '0.3';
        container.style.pointerEvents = 'none';
        if (valEl) valEl.innerText = '---';
    } else {
        container.style.opacity = '1';
        container.style.pointerEvents = 'auto';
        const g = b.filter.gain.value;
        if (valEl) valEl.innerText = (g >= 0 ? '+' : '') + g.toFixed(1);
        fader.value = Math.round(g * 10);
    }
    
    // Frequência
    freqContainer.style.opacity = '1';
    freqContainer.style.pointerEvents = 'auto';
    const f = b.filter.frequency.value;
    freqFader.value = freqToRaw(f);

    const labels = ['LOW', 'L-MID', 'H-MID', 'HIGH'];
    if (labelEl) labelEl.innerText = labels[selectedBandIdx] || 'GAIN';

    // NOVO: Atualiza a barra de informações inferior imediatamente ao selecionar
    const info = document.getElementById('eqInfo');
    if (info) {
        const labelsLong = ['LOW', 'LOW-MID', 'HI-MID', 'HIGH'];
        const f = b.filter.frequency.value;
        const g = b.filter.type.includes('pass') ? 0 : b.filter.gain.value;
        const label = labelsLong[selectedBandIdx] || 'EQ';
        info.innerText = `${label}: ${Math.round(f)}Hz | ${g.toFixed(1)}dB`;
    }
};

window.toggleATTModal = function(show) {
    const modal = document.getElementById('eqATTModal');
    if (!modal) return;
    modal.style.display = show ? 'flex' : 'none';
    if (show) {
        // Inicializa com o valor atual (puxado do channelStates)
        const ch = activeConfigChannel;
        const state = getChannelStateById(ch) || {};
        const att = (state.att !== undefined) ? state.att : 0;
        
        const input = document.getElementById('eqATTInput');
        const valEl = document.getElementById('eqATTVal');
        if (input && valEl) {
            input.value = att;
            const dbValue = att / 10;
            valEl.innerText = (dbValue > 0 ? '+' : '') + dbValue.toFixed(1) + ' dB';
        }
    }
};

window.updateATTUI = function(value) {
    const input = document.getElementById('eqATTInput');
    const valEl = document.getElementById('eqATTVal');
    if (input && valEl) {
        input.value = value;
        const dbValue = value / 10;
        valEl.innerText = (dbValue > 0 ? '+' : '') + dbValue.toFixed(1) + ' dB';
    }
}

window.eqATTInput = function(e) {
    if (!appReady) return;
    const ch = activeConfigChannel;
    const rawVal = parseInt(e.target.value);
    const dbValue = rawVal / 10;
    
    // Atualiza Texto
    const valEl = document.getElementById('eqATTVal');
    if (valEl) valEl.innerText = (dbValue > 0 ? '+' : '') + dbValue.toFixed(1) + ' dB';
    
    // Atualiza Estado Local
    const state = getChannelStateById(ch);
    if (state) state.att = rawVal;
    
    // Envia para mesa
    const attPrefix = getChannelParamPrefix(ch);
    socket.emit('control', { type: `${attPrefix}Attenuator/kAtt`, channel: ch, value: rawVal });
};

window.resetEQATT = function() {
    const ch = activeConfigChannel;
    const state = getChannelStateById(ch);
    if (!state) return;
    state.att = 0;
    const input = document.getElementById('eqATTInput');
    const valEl = document.getElementById('eqATTVal');
    if (input) input.value = 0;
    if (valEl) valEl.innerText = '0.0 dB';
    const attPrefix = getChannelParamPrefix(ch);
    socket.emit('control', { type: `${attPrefix}Attenuator/kAtt`, channel: ch, value: 0 });
};
