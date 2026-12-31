/**
 * =========================================================================================
 * COMPONENT: ChannelStrip Universal (channel_strip.js)
 * =========================================================================================
 * Arquitetura Frontend V2 - Camada de Componentes Modulares Reutilizáveis
 *
 * Responsabilidades:
 * - Renderização e controle unificado dos Channel Strips em Desktop e Mobile.
 * - Arquitetura Canônica das 7 Zonas Modulares:
 *     1. Header (Tripartite / Slot Esquerdo + Número + Lock)
 *     2. Top Action (Solo / Cue / Pre-Post)
 *     3. Display (Visor OLED digital verde neon)
 *     4. Middle Feature (Medidores no Master / Delta dB em Macros)
 *     5. Primary Action & Nudge (Botão ON + Nudge +)
 *     6. Fader Core (Régua dB, Trilho protegido, Thumb, VU Meter 60FPS WASM, Peak LED / Cortina, Nudge -)
 *     7. Footer Routing (Panpot analógico L-C-R / Duplo Pan Estéreo + Patch Badge com marquee)
 * - Cache de nós DOM O(1) em `this.elements`.
 * - Física tátil e segurança contra saltos de volume ao tocar no trilho.
 * - Suporte nativo a Roda do Mouse (0.10 dB inputs, 0.50 dB masters/sends).
 * - Nudges finos (+/- 0.05 dB) com aceleração auto-repeat em long press.
 * - Totalmente integrável ao sistema de temas YAML (--strip-*).
 * =========================================================================================
 */

class ChannelStrip {
    /**
     * @param {Object} config Configuração declarativa do canal
     */
    constructor(config = {}) {
        this.config = Object.assign({
            id: 'ch_0',
            evtCh: 0,
            chNumber: '',
            name: '',
            type: 'input',              // 'input' | 'input_paired' | 'master' | 'mix' | 'bus' | 'macro'
            layout: 'desktop',          // 'desktop' | 'mobile'
            colorBand: '',          // 'blue' | 'green' | 'paired_green' | 'amber' | 'cyan' | 'wine' | 'macro_silver'
            faderValue: 0,              // 0 a 1023
            dbValue: '-∞',
            onState: false,
            soloState: false,
            isLocked: false,
            isDisabled: false,
            isPaired: false,
            isMaster: false,
            partnerId: null,
            panL: 0,                    // -63 a +63 (ou -32 a +32)
            panR: null,
            patch: '--',
            prePost: null,              // 'PRE' | 'POST' | null
            mode: 'channel',            // 'channel' | 'macro'
            deltaDb: '--',
            hasResetBtn: false,
            callbacks: {}
        }, config);

        this.element = null;
        this.elements = {};
        this.deltaDbVal = 0;
        this.deltaResetTimer = null;
        this.nudgeTimer = null;
        this.nudgeInterval = null;
        this._lastNudgeRaw = null;
        this._lastNudgeResetTimer = null;
        this._activeNudgeStops = new Set();
        this.peakHoldTimerL = null;
        this.peakHoldTimerR = null;
        this.isDragging = false;
        this.dragStartY = 0;
        this.dragStartVal = 0;
    }

    /**
     * Renderiza o nó DOM do Channel Strip com cache O(1)
     * @returns {HTMLElement}
     */
    render() {
        const cfg = this.config;
        const isDesktop = cfg.layout === 'desktop';

        const targetCh = (cfg.evtCh !== undefined && cfg.evtCh !== null) ? cfg.evtCh : cfg.id;

        // Auto-resolução de Título/Número
        if (cfg.chNumber === undefined || cfg.chNumber === null || cfg.chNumber === '') {
            cfg.chNumber = ChannelStrip.resolveTitle(targetCh, cfg.type, cfg.isPaired, cfg.partnerId);
        }

        // Auto-resolução de Nome
        if (!cfg.name) {
            cfg.name = ChannelStrip.resolveName(targetCh, cfg.type);
        } else {
            cfg.name = cfg.name.toUpperCase();
        }

        // Auto-resolução de Faixa Cromática
        if (!cfg.colorBand) {
            cfg.colorBand = ChannelStrip.resolveColorBand(targetCh, cfg.type, cfg.isPaired);
        }

        // Auto-resolução de Patch
        if (!cfg.patch || cfg.patch === '--') {
            const autoPatch = ChannelStrip.resolvePatch(targetCh, cfg.type, cfg.isPaired, cfg.partnerId);
            if (autoPatch && autoPatch !== '--') {
                cfg.patch = autoPatch;
            }
        }

        const wrapper = document.createElement('div');
        wrapper.id = `strip_${cfg.id}`;
        const isMaster = cfg.isMaster || cfg.type === 'master';
        const isMacro = cfg.mode === 'macro' || (cfg.type && cfg.type.startsWith('macro'));
        const isVolumeGeral = cfg.mode === 'macro_aux' || cfg.type === 'macro_aux' || cfg.mode === 'macro_musician' || cfg.type === 'macro_musician' || cfg.name === 'AUX GERAL' || cfg.name === 'VOLUME GERAL' || cfg.isVolumeGeral === true;

        wrapper.className = [
            'channel-strip-wrapper',
            isDesktop ? 'desk-strip' : 'mobile-strip',
            cfg.isPaired ? 'paired-channel' : '',
            isMaster ? 'is-master' : '',
            isMacro ? 'is-macro' : '',
            isVolumeGeral ? 'is-volume-geral' : '',
            cfg.onState ? 'is-on desk-on-bg' : '',
            cfg.isLocked ? 'is-locked' : '',
            cfg.isDisabled ? 'is-disabled' : '',
            cfg.colorBand ? `band-${cfg.colorBand}` : '',
            cfg.customClass || ''
        ].filter(Boolean).join(' ');

        wrapper.dataset.id = cfg.id;
        wrapper.dataset.ch = isMaster ? 'master' : (cfg.evtCh !== undefined && cfg.evtCh !== null ? cfg.evtCh : cfg.id);
        const actionTarget = this._getActionTarget();
        if (actionTarget !== undefined && actionTarget !== null && !isMacro && !isVolumeGeral) {
            wrapper.dataset.actionCh = String(actionTarget);
        }
        if (cfg.partnerId !== undefined && cfg.partnerId !== null) {
            wrapper.dataset.partnerCh = cfg.partnerId;
        }
        wrapper.dataset.layout = cfg.layout;
        wrapper.dataset.type = cfg.type;

        wrapper.innerHTML = isDesktop ? this._buildDesktopHTML() : this._buildMobileHTML();

        this.element = wrapper;
        this._cacheElements();
        this._bindEvents();

        requestAnimationFrame(() => this._checkMarquee());

        return wrapper;
    }

    /**
     * Retorna o título/número do canal formatado para o header (sem o prefixo 'CH ')
     * @returns {string}
     * @private
     */
    _getHeaderTitle() {
        const num = String(this.config.chNumber !== undefined && this.config.chNumber !== null ? this.config.chNumber : '');
        if (num.startsWith('CH ')) {
            return num.substring(3);
        }
        return num;
    }

    /**
     * Retorna o SVG do botão de ações no cabeçalho Desktop (⋮ quando livre, cadeado quando travado)
     * @param {boolean} isLocked
     * @returns {string}
     * @private
     */
    _getHeaderActionIconHTML(isLocked) {
        if (isLocked) {
            return `
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
                    <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
                </svg>
            `;
        }
        return `
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <circle cx="12" cy="5" r="2.2"></circle>
                <circle cx="12" cy="12" r="2.2"></circle>
                <circle cx="12" cy="19" r="2.2"></circle>
            </svg>
        `;
    }

    /**
     * Retorna o limite absoluto de Pan para o tipo do strip (32 para BUS, 63 para Inputs/ST IN/Master)
     * @returns {number}
     * @private
     */
    _getPanMax() {
        const type = this.config.type;
        return (type === 'bus' || type === 'bus_paired') ? 32 : 63;
    }

    /**
     * Calcula valor clampado e percentual (0..100%) de posicionamento do thumb de Pan
     * @param {number} val
     * @returns {{ clamped: number, pct: number, maxPan: number }}
     * @private
     */
    _getPanMetrics(val) {
        const maxPan = this._getPanMax();
        const num = Number(val);
        const clamped = Math.max(-maxPan, Math.min(maxPan, Number.isFinite(num) ? num : 0));
        const pct = ((clamped + maxPan) / (maxPan * 2)) * 100;
        return { clamped, pct, maxPan };
    }

    /**
     * Indica se o strip utiliza duplo panpot (L/R)
     * @returns {boolean}
     * @private
     */
    _isDualPan() {
        const cfg = this.config;
        return Boolean(
            cfg.isPaired ||
            cfg.type === 'bus_paired' ||
            cfg.type === 'st_in' ||
            cfg.type === 'input_paired' ||
            (cfg.panR !== null && cfg.panR !== undefined)
        );
    }

    /**
     * Constrói o HTML estrutural para o layout Desktop (Compacto, Gap Zero, 7 Zonas)
     * @returns {string}
     * @private
     */
    _buildDesktopHTML() {
        const cfg = this.config;
        const isMacro = cfg.mode === 'macro' || (cfg.type && cfg.type.startsWith('macro'));
        const isPaired = cfg.isPaired;
        const isMaster = cfg.type === 'master' || cfg.isMaster;
        const isDualMeter = isPaired || isMaster || cfg.type === 'bus_paired' || cfg.type === 'st_in' || cfg.type === 'input_paired';
        const isDualPan = this._isDualPan();
        const hasPan = cfg.hasPan !== false && cfg.type !== 'mix' && cfg.type !== 'mix_paired' && !isMacro && !isMaster;
        const maxPan = this._getPanMax();
        const panLMetrics = this._getPanMetrics((cfg.panL !== null && cfg.panL !== undefined) ? cfg.panL : (isDualPan ? -maxPan : 0));
        const panRMetrics = this._getPanMetrics((cfg.panR !== null && cfg.panR !== undefined) ? cfg.panR : maxPan);

        if (isMacro) {
            const hasConfig = cfg.hasConfig !== false && cfg.mode !== 'macro_aux' && cfg.type !== 'macro_aux';
            const hasReset = cfg.hasResetBtn === true || cfg.mode === 'macro_aux' || cfg.type === 'macro_aux';

            return `
                <div class="desk-label-wrapper">
                    <span class="desk-ch-num">${this._getHeaderTitle()}</span>
                </div>
                <div class="desk-ch-name-zone">
                    <span class="desk-ch-name">${(cfg.name || '').toUpperCase().replace(' ', '<br>')}</span>
                </div>
                <div class="desk-macro-feature-zone">
                    ${hasConfig ? `<button class="macro-config-btn">CONFIG</button>` : ''}
                    <div class="macro-delta-display">${cfg.deltaDb || '--'}</div>
                </div>
                <div class="desk-fader-core macro-fader-core">
                    <button class="desk-big-nudge btn-nudge-plus" title="Aumentar">
                        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"><line x1="12" y1="4" x2="12" y2="20"></line><line x1="4" y1="12" x2="20" y2="12"></line></svg>
                    </button>
                    <button class="desk-big-nudge btn-nudge-minus" title="Diminuir">
                        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"><line x1="4" y1="12" x2="20" y2="12"></line></svg>
                    </button>
                </div>
                ${hasReset ? `
                    <div class="macro-reset-container">
                        <button class="btn-zerar-sends">ZERAR</button>
                    </div>
                ` : ''}
                <div class="desk-footer-zone macro-footer">
                    <div class="desk-patch-area">
                        <span>${this._getHeaderTitle()}</span>
                    </div>
                </div>
            `;
        }

        return `
            <!-- ZONA 1: Header Tripartite -->
            <div class="desk-label-wrapper ${cfg.onState ? 'label-on' : ''}">
                <span class="desk-slot-left"></span>
                <span class="desk-ch-num">${this._getHeaderTitle()}</span>
                <span class="desk-slot-right" role="button" aria-label="${cfg.isLocked ? 'Canal Travado — Operações do Canal' : 'Operações do Canal'}" title="${cfg.isLocked ? 'Canal Travado — Operações do Canal' : 'Operações do Canal'}">
                    ${this._getHeaderActionIconHTML(cfg.isLocked)}
                </span>
            </div>

            <!-- ZONA 2: Top Action / Solo -->
            <div class="desk-top-action-zone">
                ${cfg.prePost ? `
                    <button class="btn-pre-post ${cfg.prePost.toLowerCase()}">${cfg.prePost}</button>
                ` : isMaster ? `
                    <button id="master-solo-btn" class="desk-btn-solo master-solo-btn" disabled>SOLO</button>
                ` : `
                    <button class="desk-btn-solo ${cfg.soloState ? 'active' : ''}">SOLO</button>
                `}
            </div>

            <!-- ZONA 3: Display OLED -->
            <div class="desk-ch-name-zone">
                <span class="desk-ch-name">${(cfg.name || '').toUpperCase()}</span>
            </div>

            <!-- ZONA 4: Middle Feature (Painel de Medidores Master ou Painel de Posição do Auxiliar) -->
            ${isMaster ? `
                <div class="desk-feature-box feature-meters desk-master-meters-toggle" title="Configurar Posição dos Medidores">
                    <div class="desk-feature-title meters-title">MEDIDORES</div>
                    <div class="desk-feature-row"><span class="desk-feature-lbl">MASTER:</span><span class="desk-feature-badge master-badge">${window.currentMeterPosMasterLabel || 'POST'}</span></div>
                    <div class="desk-feature-row"><span class="desk-feature-lbl">CANAIS:</span><span class="desk-feature-badge channels-badge">${window.currentMeterPosChannelsLabel || 'PREEQ'}</span></div>
                </div>
            ` : (cfg.hasPositionPanel || cfg.positionPanel ? `
                <div class="desk-feature-box feature-position" title="Configurar Posição de Envio">
                    <div class="desk-feature-title position-title">POSIÇÃO</div>
                    <div class="desk-feature-row">
                        <span class="desk-feature-lbl">GLOBAL:</span>
                        <span class="desk-feature-badge position-badge global-badge">${cfg.positionGlobal || 'PRE'}</span>
                    </div>
                    <div class="desk-feature-row">
                        <span class="desk-feature-lbl">PRE-P:</span>
                        <span class="desk-feature-badge position-badge prep-badge">${cfg.positionPrePoint || 'PRE ON'}</span>
                    </div>
                </div>
            ` : '')}

            <!-- ZONA 5: Primary Action (ON), Nudge Superior & Leitura dB -->
            <div class="desk-primary-action-zone">
                <button class="desk-btn-on ${cfg.onState ? 'active' : ''}">ON</button>
                <button class="desk-nudge-btn desk-nudge-plus" title="Nudge + (Clique ou segure)">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"><line x1="12" y1="4" x2="12" y2="20"></line><line x1="4" y1="12" x2="20" y2="12"></line></svg>
                </button>
                <div class="desk-db-readout">${cfg.dbValue || '-10.00'}</div>
            </div>

            <!-- ZONA 6: Fader Core (Régua, Fader Rail, VU Meter & Peak LED, Nudge -) -->
            <div class="desk-fader-core">
                <div class="desk-fader-track-area">

                    <!-- Régua de dB Analógica Completa -->
                    <div class="desk-db-ruler ${isMaster ? 'master-ruler' : ''}">
                        ${isMaster ? `
                            <span class="mark-p10">0</span>
                            <span class="mark-p5">-5</span>
                            <span class="mark-0">-10</span>
                            <span class="mark-m5">-15</span>
                            <span class="mark-m10">-20</span>
                            <span class="mark-m20">-30</span>
                            <span class="mark-m30">-40</span>
                            <span class="mark-m40">-50</span>
                            <span class="mark-inf">-∞</span>
                        ` : `
                            <span class="mark-p10">+10</span>
                            <span class="mark-p5">+5</span>
                            <span class="mark-0">0</span>
                            <span class="mark-m5">-5</span>
                            <span class="mark-m10">-10</span>
                            <span class="mark-m15">-15</span>
                            <span class="mark-m20">-20</span>
                            <span class="mark-m30">-30</span>
                            <span class="mark-m40">-40</span>
                            <span class="mark-m50">-50</span>
                            <span class="mark-inf">-∞</span>
                        `}
                    </div>

                    <!-- Trilho do Fader (Protegido contra saltos de clique) -->
                    <div class="desk-fader-rail">
                        <div class="desk-rail-groove"></div>
                        <div class="desk-fader-thumb" style="--fader-pos: ${((cfg.faderValue || 0) / 1023).toFixed(4)};">
                            <div class="thumb-center-line"></div>
                        </div>
                    </div>

                    <!-- VU Meter 60FPS + Peak LED Circular -->
                    <div class="desk-meter-column">
                        <!-- Peak LED Circular -->
                        <div class="desk-peak-led-group">
                            <div class="desk-peak-led peak-l"></div>
                            ${isDualMeter ? `<div class="desk-peak-led peak-r"></div>` : ''}
                        </div>

                        <!-- Barra de Medidor VU Gradiente Físico -->
                        <div class="desk-meter-bar-track">
                            <div class="desk-vu-fill vu-l"></div>
                            ${isDualMeter ? `<div class="desk-vu-fill vu-r"></div>` : ''}
                        </div>
                    </div>

                </div>

                <!-- Nudge Inferior (-) -->
                <div class="desk-nudge-bottom-container">
                    <button class="desk-nudge-btn desk-nudge-minus" title="Nudge - (Clique ou segure)">
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"><line x1="4" y1="12" x2="20" y2="12"></line></svg>
                    </button>
                </div>
            </div>

            <!-- ZONA 7: Footer Routing & Panpot -->
            <div class="desk-footer-zone">
                ${hasPan ? (isDualPan ? `
                    <!-- Duplo Panpot Analógico Real Empilhado (L / R) -->
                    <div class="desk-dual-pan-container">
                        <!-- Trilha Pan L (Canal Ímpar / Left) -->
                        <div class="desk-pan-row">
                            <span class="pan-ch-label">L</span>
                            <div class="desk-pan-track desk-dual-track">
                                <div class="desk-pan-center-line"></div>
                                <div class="desk-pan-thumb" style="--pan-val: ${panLMetrics.clamped}; --pan-max: ${panLMetrics.maxPan}; left: ${panLMetrics.pct}%;"></div>
                            </div>
                            <span class="pan-val-label">${panLMetrics.clamped}</span>
                        </div>
                        <!-- Trilha Pan R (Canal Par / Right) -->
                        <div class="desk-pan-row">
                            <span class="pan-ch-label">R</span>
                            <div class="desk-pan-track desk-dual-track">
                                <div class="desk-pan-center-line"></div>
                                <div class="desk-pan-thumb" style="--pan-val: ${panRMetrics.clamped}; --pan-max: ${panRMetrics.maxPan}; left: ${panRMetrics.pct}%;"></div>
                            </div>
                            <span class="pan-val-label">${panRMetrics.clamped}</span>
                        </div>
                    </div>
                ` : `
                    <!-- Panpot Analógico L-C-R com Linha Central -->
                    <div class="desk-pan-container">
                        <div class="desk-pan-labels">
                            <span>L</span><span>C</span><span>R</span>
                        </div>
                        <div class="desk-pan-track">
                            <div class="desk-pan-center-line"></div>
                            <div class="desk-pan-thumb ${panLMetrics.clamped === 0 ? 'pan-center' : ''}" style="--pan-val: ${panLMetrics.clamped}; --pan-max: ${panLMetrics.maxPan}; left: ${panLMetrics.pct}%;"></div>
                        </div>
                    </div>
                `) : ''}
                <div class="desk-patch-area">
                    <span class="marquee-text">${cfg.patch || ''}</span>
                </div>
            </div>

            <!-- Overlay de Bloqueio se Travado (Locked) -->
            ${cfg.isLocked ? `
                <div class="desk-lock-overlay">
                    <div class="lock-badge-btn" title="Clique para destravar">🔒</div>
                </div>
            ` : ''}
        `;
    }

    /**
     * Constrói o HTML Mobile com Cortina VU Integral
     * @private
     */
    _buildMobileHTML() {
        const cfg = this.config;
        const isMacro = cfg.mode === 'macro' || (cfg.type && cfg.type.startsWith('macro'));
        const isPaired = cfg.isPaired;
        const isMaster = cfg.type === 'master' || cfg.isMaster;
        const isDualMeter = isPaired || isMaster || cfg.type === 'bus_paired' || cfg.type === 'st_in' || cfg.type === 'input_paired';

        if (isMacro) {
            const hasConfig = cfg.hasConfig !== false && cfg.mode !== 'macro_aux' && cfg.type !== 'macro_aux';
            const hasReset = cfg.hasResetBtn === true || cfg.mode === 'macro_aux' || cfg.type === 'macro_aux';

            return `
                <div class="mobile-card-header">
                    ${this._getHeaderTitle()}
                </div>
                <div class="mobile-display-name">
                    ${(cfg.name || '').toUpperCase()}
                </div>
                <div class="mobile-macro-feature-zone">
                    ${hasConfig ? `<button class="macro-config-btn">CONFIG</button>` : ''}
                    <div class="mobile-macro-delta-display macro-delta-display">${cfg.deltaDb || '--'}</div>
                </div>
                <div class="mobile-macro-fader-core">
                    <button class="mobile-big-nudge btn-nudge-plus" title="Aumentar">
                        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"><line x1="12" y1="4" x2="12" y2="20"></line><line x1="4" y1="12" x2="20" y2="12"></line></svg>
                    </button>
                    <button class="mobile-big-nudge btn-nudge-minus" title="Diminuir">
                        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"><line x1="4" y1="12" x2="20" y2="12"></line></svg>
                    </button>
                </div>
                ${hasReset ? `
                    <div class="mobile-macro-reset-container">
                        <button class="mobile-btn-zerar">ZERAR</button>
                    </div>
                ` : ''}
            `;
        }

        return `
            <!-- Cortina de Medidor VU de Fundo Integral (100% da área do card) -->
            <div class="mobile-meter-curtain-container">
                <div class="mobile-meter-curtain vu-l"></div>
                ${isDualMeter ? `<div class="mobile-meter-curtain vu-r"></div>` : ''}
            </div>

            <!-- Conteúdo dos Controles sobre a Cortina -->
            <div class="mobile-card-content">

                <!-- Zona 1: Header Centralizado -->
                <div class="mobile-card-header">
                    ${this._getHeaderTitle()}
                </div>

                <!-- Zona 3: Display do Canal -->
                <div class="mobile-display-name">
                    ${(cfg.name || '').toUpperCase()}
                </div>

                <!-- Zona 5: Botão ON (Mute) -->
                <div class="mobile-primary-action">
                    <button class="mobile-btn-on ${cfg.onState ? 'active' : ''}">ON</button>
                </div>

                <!-- Zona 2: Top Action / Solo / Pre -->
                <div class="mobile-top-action">
                    ${cfg.prePost ? `
                        <button class="mobile-btn-pre ${cfg.prePost.toLowerCase()}">${cfg.prePost}</button>
                    ` : isMaster ? `
                        <button id="master-solo-btn" class="mobile-btn-solo master-solo-btn" disabled>SOLO</button>
                    ` : `
                        <button class="mobile-btn-solo ${cfg.soloState ? 'active' : ''}">SOLO</button>
                    `}
                </div>

                <!-- Zona 4: Middle Feature (Medidores Master ou Posição Auxiliar no Mobile) -->
                ${isMaster ? `
                    <div class="mobile-feature-action mobile-master-meters-toggle" title="Configurar Posição dos Medidores">
                        <button class="mobile-btn-feature mobile-btn-medidores">MEDIDORES</button>
                    </div>
                ` : (cfg.hasPositionPanel || cfg.positionPanel ? `
                    <div class="mobile-feature-action" title="Configurar Posição de Envio">
                        <button class="mobile-btn-feature mobile-btn-posicao">POSIÇÃO</button>
                    </div>
                ` : '')}

                <!-- Nudge Superior (+) -->
                <div class="mobile-nudge-container mobile-nudge-top">
                    <button class="mobile-nudge-btn mobile-nudge-plus" title="Nudge + (Toque ou segure)">
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"><line x1="12" y1="4" x2="12" y2="20"></line><line x1="4" y1="12" x2="20" y2="12"></line></svg>
                    </button>
                </div>

                <!-- Fader Rail Central (Sem salto ao toque direto) -->
                <div class="mobile-fader-track-area">
                    <!-- Régua Simplificada Mobile (0, -10, -30) -->
                    <div class="mobile-db-ruler ${isMaster ? 'master-ruler' : ''}">
                        <span class="mark-0">0 ─</span>
                        <span class="mark-m10">-10 ─</span>
                        <span class="mark-m30">-30 ─</span>
                    </div>

                    <div class="mobile-fader-groove"></div>
                    <div class="mobile-fader-thumb" style="--fader-pos: ${((cfg.faderValue || 0) / 1023).toFixed(4)};">
                        <div class="thumb-center-line"></div>
                    </div>
                </div>

                <!-- Nudge Inferior (-) e Cluster Compacto -->
                <div class="mobile-nudge-container mobile-nudge-bottom mobile-nudge-cluster">
                    <button class="mobile-nudge-btn mobile-nudge-minus" title="Nudge - (Toque ou segure)">
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"><line x1="4" y1="12" x2="20" y2="12"></line></svg>
                    </button>
                    <button class="mobile-nudge-btn mobile-nudge-plus mobile-nudge-plus-cluster" title="Nudge + (Toque ou segure)">
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"><line x1="12" y1="4" x2="12" y2="20"></line><line x1="4" y1="12" x2="20" y2="12"></line></svg>
                    </button>
                </div>

                <!-- Zona 6: Leitura Numérica Neon em dB -->
                <div class="mobile-db-readout">
                    ${cfg.dbValue || '-17.50 dB'}
                </div>

                <!-- Patch I/O (Mobile) -->
                ${cfg.patch !== undefined && cfg.patch !== null && cfg.patch !== '' ? `
                    <div class="mobile-patch-readout" title="${cfg.patch}">
                        ${cfg.patch}
                    </div>
                ` : ''}

            </div>

            <!-- Overlay de Travamento Mobile -->
            ${cfg.isLocked ? `
                <div class="mobile-lock-overlay">
                    <div class="lock-badge-btn" title="Toque para destravar">🔒</div>
                </div>
            ` : ''}
        `;
    }

    /**
     * Cache O(1) de todos os nós DOM internos
     * @private
     */
    _cacheElements() {
        const root = this.element;
        if (!root) return;

        this.elements = {
            wrapper: root,
            headerNum: root.querySelector('.desk-label-wrapper, .mobile-card-header, .mobile-header-zone, .desk-ch-num, .mobile-ch-num'),
            lockSlot: root.querySelector('.desk-slot-right'),
            nameDisplay: root.querySelector('.desk-ch-name, .mobile-display-name'),
            soloBtn: root.querySelector('.desk-btn-solo, .mobile-btn-solo'),
            btnPre: root.querySelector('.btn-pre-post, .mobile-btn-pre'),
            onBtn: root.querySelector('.desk-btn-on, .mobile-btn-on'),
            nudgePlus: root.querySelector('.desk-nudge-plus, .mobile-nudge-plus, .btn-nudge-plus'),
            nudgeMinus: root.querySelector('.desk-nudge-minus, .mobile-nudge-minus, .btn-nudge-minus'),
            faderArea: root.querySelector('.desk-fader-track-area, .mobile-fader-track-area'),
            faderRail: root.querySelector('.desk-fader-rail, .mobile-fader-groove'),
            faderThumb: root.querySelector('.desk-fader-thumb, .mobile-fader-thumb'),
            dbReadout: root.querySelector('.desk-db-readout, .mobile-db-readout'),
            deltaDisplay: root.querySelector('.macro-delta-display'),
            patchArea: root.querySelector('.desk-patch-area'),
            patchText: root.querySelector('.desk-patch-area .marquee-text, .mobile-patch-readout'),
            mobilePatch: root.querySelector('.mobile-patch-readout'),
            vuL: root.querySelector('.vu-l'),
            vuR: root.querySelector('.vu-r'),
            peakL: root.querySelector('.peak-l'),
            peakR: root.querySelector('.peak-r'),
            lockOverlay: root.querySelector('.desk-lock-overlay, .mobile-lock-overlay'),
            lockBadgeBtn: root.querySelector('.lock-badge-btn')
        };
    }

    /**
     * Conecta todos os manipuladores de eventos do componente
     * @private
     */
    _bindEvents() {
        const els = this.elements;
        const cfg = this.config;

        // 1. Bloqueio de salto de volume no clique direto no trilho
        if (els.faderArea) {
            els.faderArea.addEventListener('mousedown', (e) => {
                if (e.target === els.faderThumb || els.faderThumb?.contains(e.target)) return;
                this._emitEvent('rail_blocked', { message: 'Trilho protegido contra toque direto.' });
            });
            els.faderArea.addEventListener('touchstart', (e) => {
                if (e.target === els.faderThumb || els.faderThumb?.contains(e.target)) return;
                this._emitEvent('rail_blocked', { message: 'Trilho protegido contra toque direto.' });
            }, { passive: true });
        }

        // 2. Arraste do Fader Thumb (Pointer Events com RAF Throttling)
        if (els.faderThumb && !cfg.isDisabled && !cfg.isLocked) {
            let rafId = null;
            let pendingVal = null;
            let pendingDbText = null;

            const emitThrottled = (newVal, dbText) => {
                pendingVal = newVal;
                pendingDbText = dbText;
                if (!rafId) {
                    rafId = requestAnimationFrame(() => {
                        rafId = null;
                        if (pendingVal !== null) {
                            this._emitEvent('fader_change', { value: pendingVal, dbText: pendingDbText });
                        }
                    });
                }
            };

            const onPointerDown = (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.isDragging = true;
                this.dragStartY = e.clientY;
                this.dragStartVal = this.config.faderValue || 0;
                try { els.faderThumb.setPointerCapture(e.pointerId); } catch (_) {}
                els.faderThumb.style.cursor = 'grabbing';
            };

            els.faderThumb.addEventListener('pointerdown', onPointerDown);

            els.faderThumb.addEventListener('pointermove', (e) => {
                if (!this.isDragging) return;
                const thumbH = els.faderThumb ? (els.faderThumb.offsetHeight || 38) : 38;
                const railHeight = els.faderArea ? (els.faderArea.clientHeight || 200) : 200;
                const travelDist = Math.max(1, railHeight - thumbH);
                const deltaY = this.dragStartY - e.clientY; // Subir = positivo
                const deltaVal = (deltaY / travelDist) * 1023;
                const newVal = Math.max(0, Math.min(1023, Math.round(this.dragStartVal + deltaVal)));

                if (newVal === this.config.faderValue) return;

                const isMaster = this.config.isMaster || this.config.type === 'master';
                const isDesktop = this.config.layout === 'desktop';
                const dbText = typeof rawToDb === 'function' ? rawToDb(newVal, !isDesktop, isMaster) : `${newVal}`;

                this.setFaderValue(newVal, dbText);
                emitThrottled(newVal, dbText);
            });

            const stopDrag = (e) => {
                if (this.isDragging) {
                    this.isDragging = false;
                    try { els.faderThumb.releasePointerCapture(e.pointerId); } catch (_) {}
                    els.faderThumb.style.cursor = 'grab';
                    if (rafId) {
                        cancelAnimationFrame(rafId);
                        rafId = null;
                    }
                    if (pendingVal !== null) {
                        this._emitEvent('fader_change', { value: pendingVal, dbText: pendingDbText });
                        pendingVal = null;
                        pendingDbText = null;
                    }
                }
            };

            els.faderThumb.addEventListener('pointerup', stopDrag);
            els.faderThumb.addEventListener('pointercancel', stopDrag);
        }

        // 3. Roda do Mouse (ajusta volume ao rolar sobre a área do fader ou botões +/- do macro)
        const isMacro = cfg.mode === 'macro' || (cfg.type && cfg.type.startsWith('macro'));
        if (!cfg.isDisabled && !cfg.isLocked && isMacro && this.element) {
            const isMacroMusician = cfg.mode === 'macro_musician' || cfg.type === 'macro_musician';
            const isMacroAux = cfg.mode === 'macro_aux' || cfg.type === 'macro_aux';
            const macroWheelStep = isMacroMusician ? 0.25 : (isMacroAux ? 0.10 : 0.05);
            const macroNudgeButtons = this.element.querySelectorAll('.desk-big-nudge, .mobile-big-nudge');
            const handleMacroWheel = (e) => {
                if (this.config.isDisabled || this.config.isLocked) return;
                e.preventDefault();
                e.stopPropagation();
                const dir = e.deltaY < 0 ? 1 : -1;
                const res = this._emitEvent('nudge', { direction: dir, step: macroWheelStep });
                if (res !== false) {
                    this._applyMacroDelta(dir, macroWheelStep);
                }
                this._emitEvent('wheel', { dir, step: macroWheelStep, deltaY: e.deltaY });
            };
            macroNudgeButtons.forEach(btn => {
                btn.addEventListener('wheel', handleMacroWheel, { passive: false });
            });
        } else if (!cfg.isDisabled && !cfg.isLocked && !isMacro && els.faderArea) {
            els.faderArea.addEventListener('wheel', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const isFine = (cfg.type === 'mix' || cfg.type === 'bus' || cfg.type === 'bus_paired' || cfg.type === 'aux_send') ? 0.50 : 0.10;
                const dir = e.deltaY < 0 ? 1 : -1;

                if (typeof this.config.callbacks.fader_change === 'function') {
                    const isMaster = this.config.isMaster || this.config.type === 'master';
                    const isDesktop = this.config.layout === 'desktop';
                    const currentRaw = this.config.faderValue || 0;
                    const newRaw = typeof getSteppedRaw === 'function' ? getSteppedRaw(currentRaw, dir, isFine, isMaster) : Math.max(0, Math.min(1023, currentRaw + (dir * 10)));
                    const dbText = typeof rawToDb === 'function' ? rawToDb(newRaw, !isDesktop, isMaster) : `${newRaw}`;
                    this.setFaderValue(newRaw, dbText);
                    this._emitEvent('fader_change', { value: newRaw, dbText });
                } else if (typeof this.config.faderValue === 'number') {
                    this._applyNudgeStep(dir, isFine);
                }

                this._emitEvent('wheel', { dir, step: isFine, deltaY: e.deltaY });
            }, { passive: false });
        }

        // 4. Nudges com Step Fino e Auto-Repeat Acelerado em Long Press
        const plusButtons = this.element.querySelectorAll('.desk-nudge-plus, .mobile-nudge-plus, .btn-nudge-plus');
        plusButtons.forEach(btn => this._setupNudgeButton(btn, 1));

        const minusButtons = this.element.querySelectorAll('.desk-nudge-minus, .mobile-nudge-minus, .btn-nudge-minus');
        minusButtons.forEach(btn => this._setupNudgeButton(btn, -1));

        // 5. Botão ON / Mute
        if (els.onBtn) {
            els.onBtn.addEventListener('click', () => {
                const isMaster = this.config.isMaster || this.config.type === 'master';
                const newState = !this.config.onState;

                // Se for o canal Master e estiver LIGADO, não escurece/desliga visualmente antes da confirmação no modal
                if (isMaster && this.config.onState) {
                    this._emitEvent('on_toggle', { state: newState });
                    return;
                }

                this.setOnState(newState);
                this._emitEvent('on_toggle', { state: newState });
            });
        }

        // 6. Botão SOLO
        if (els.soloBtn && !cfg.isDisabled && !cfg.isLocked) {
            els.soloBtn.addEventListener('click', () => {
                const isMaster = this.config.isMaster || this.config.type === 'master';
                if (isMaster) {
                    if (typeof clearAllSolos === 'function') {
                        clearAllSolos();
                    }
                    this._emitEvent('solo_toggle', { action: 'clear' });
                    return;
                }
                const newState = !this.config.soloState;
                this.setSoloState(newState);
                this._emitEvent('solo_toggle', { state: newState });
            });
        }

        // 6.1 Botão PRE / POST do Envio Auxiliar
        const prePostBtn = this.element.querySelector('.btn-pre-post, .mobile-btn-pre');
        if (prePostBtn && !cfg.isDisabled && !cfg.isLocked && cfg.prePost !== 'FIXED') {
            prePostBtn.addEventListener('click', () => {
                const current = (this.config.prePost || 'PRE').toUpperCase();
                const next = current === 'PRE' ? 'POST' : 'PRE';
                this.config.prePost = next;
                prePostBtn.textContent = next;
                prePostBtn.className = (this.config.layout === 'mobile' ? 'mobile-btn-pre' : 'btn-pre-post') + ' ' + next.toLowerCase();
                this._emitEvent('pre_post_toggle', { mode: next, channel: this.config.chNumber });
            });
        }

        // 7. Ação de Operações do Canal no cabeçalho Desktop (⋮ / Cadeado)
        const lockSlot = els.lockSlot || this.element.querySelector('.desk-slot-right, .desk-label-lock');
        if (lockSlot) {
            lockSlot.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this._openChannelActions('slot');
            });
        }

        // 8. Interação da Barra de Pan (Click -> Tip, Long Press Drag -> Mover, Double Click -> Centralizar)
        this._bindPanEvents();

        // 9. Abertura do Modal de Configuração de Medidores (Master Desktop & Mobile)
        const metersToggle = this.element.querySelector('.desk-master-meters-toggle, .desk-feature-box.feature-meters, .mobile-btn-medidores');
        if (metersToggle) {
            metersToggle.addEventListener('click', (e) => {
                e.stopPropagation();
                if (typeof window.openMeterConfigModal === 'function') {
                    window.openMeterConfigModal('master');
                }
                this._emitEvent('meters_config_click', { target: 'master' });
            });
        }

        // 9.1 Abertura do Modal de Configuração de Posição do Auxiliar (MIX / Aux Sends Desktop & Mobile)
        const positionToggle = this.element.querySelector('.desk-feature-box.feature-position, .mobile-btn-posicao');
        if (positionToggle) {
            positionToggle.addEventListener('click', (e) => {
                e.stopPropagation();
                const mixIdx = typeof this.config.mixIdx === 'number' ? this.config.mixIdx : (parseInt(String(this.config.chNumber).replace(/\D/g, ''), 10) || 1);
                if (typeof window.openAuxConfigModal === 'function') {
                    window.openAuxConfigModal(mixIdx);
                }
                this._emitEvent('position_config_click', { mixIdx, chNumber: this.config.chNumber });
            });
        }

        // 10. Abertura do Modal de Configuração do Macro Fader (Desktop & Mobile)
        const macroConfigBtn = this.element.querySelector('.macro-config-btn, .macro-fader-config-btn');
        if (macroConfigBtn) {
            macroConfigBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (typeof window.openMacroConfig === 'function') {
                    window.openMacroConfig();
                } else if (typeof window.openMacroConfigModal === 'function') {
                    window.openMacroConfigModal();
                }
                this._emitEvent('macro_config_click', { mode: this.config.mode || 'macro' });
            });
        }

        // 11. Botão ZERAR Envios do Macro Aux Geral (Desktop & Mobile)
        const zerarBtn = this.element.querySelector('.btn-zerar-sends, .mobile-btn-zerar');
        if (zerarBtn) {
            zerarBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (this.config.isDisabled || this.config.isLocked) return;
                if (typeof window.confirmZeroSends === 'function') {
                    window.confirmZeroSends(this.config.chNumber);
                }
                this._emitEvent('zerar_sends_click', { channel: this.config.chNumber });
            });
        }

        // 12. Clique no Cabeçalho (Header) / Configuração do Canal
        if (els.headerNum && !cfg.isDisabled) {
            els.headerNum.addEventListener('click', (e) => {
                if (this.config.isLocked) return;
                e.stopPropagation();
                this._emitEvent('header_click', { channel: this.config.evtCh, chNumber: this.config.chNumber });
            });
        }

        // 13. Clique no Visor OLED de Nome
        if (els.nameDisplay && !cfg.isDisabled) {
            els.nameDisplay.addEventListener('click', (e) => {
                if (this.config.isLocked) return;
                e.stopPropagation();
                this._emitEvent('name_click', { channel: this.config.evtCh, name: this.config.name });
            });
        }

        // 14. Interação no Overlay de Travamento (Desktop vs Mobile)
        const lockOverlay = els.lockOverlay || this.element.querySelector('.desk-lock-overlay, .mobile-lock-overlay');
        if (lockOverlay) {
            this._bindLockOverlayInteraction(lockOverlay);
        }

        // 15. Botão direito Desktop e Long-Press Mobile (Modal Unificado de Operações)
        const isMacroCard = this.config.mode === 'macro' ||
            this.config.mode === 'macro_aux' ||
            this.config.mode === 'macro_musician' ||
            (this.config.type && this.config.type.startsWith('macro')) ||
            this.config.isVolumeGeral === true;

        if (this.config.layout === 'desktop' && !isMacroCard && !cfg.isDisabled && this.element) {
            this.element.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this._openChannelActions('contextmenu');
            });
        }

        if (this.config.layout === 'mobile' && !isMacroCard) {
            const openModal = () => this._openChannelActions('longpress');

            const rawTargets = [
                els.headerNum,
                els.nameDisplay,
                this.element.querySelector('.mobile-card-header'),
                els.faderArea,
                els.faderRail
            ].filter(Boolean);

            const targets = Array.from(new Set(rawTargets)).filter(
                (t, _, arr) => !arr.some(other => other !== t && other.contains(t))
            );

            targets.forEach(target => {
                this._bindGesture(target, openModal, null);
            });
        }
    }

    /**
     * Configura interatividade do Panpot (Single e Dual)
     * @private
     */
    _bindPanEvents() {
        const root = this.element;
        if (!root || this.config.isDisabled || this.config.isLocked) return;

        // Single Pan
        const singleTrack = root.querySelector('.desk-pan-container .desk-pan-track');
        if (singleTrack) {
            this._setupPanTrackInteraction(singleTrack, null, root.querySelector('.desk-pan-container'));
        }

        // Dual Pan (L e R)
        const dualRows = root.querySelectorAll('.desk-dual-pan-container .desk-pan-row');
        if (dualRows && dualRows.length >= 2) {
            const rowL = dualRows[0];
            const trackL = rowL.querySelector('.desk-pan-track');
            if (trackL) this._setupPanTrackInteraction(trackL, 'L', rowL);

            const rowR = dualRows[1];
            const trackR = rowR.querySelector('.desk-pan-track');
            if (trackR) this._setupPanTrackInteraction(trackR, 'R', rowR);
        }
    }

    /**
     * Gerencia Long Press, Drag, Double Click e Click Tip para um trilho de Pan
     * @private
     */
    _setupPanTrackInteraction(trackEl, side = null, rowEl = null) {
        let pressStartTime = 0;
        let longPressTimer = null;
        let pendingTipTimer = null;
        let isDragging = false;
        let lastClickTime = 0;
        let didResetOnDown = false;

        const containerEl = rowEl || trackEl;

        const cancelTip = () => {
            if (pendingTipTimer) {
                clearTimeout(pendingTipTimer);
                pendingTipTimer = null;
            }
            if (typeof window.BubbleModal !== 'undefined') {
                window.BubbleModal.hideImmediate();
            }
        };

        const maxPan = this._getPanMax();

        const getValFromClientX = (clientX) => {
            const rect = trackEl.getBoundingClientRect();
            if (!rect.width) return 0;
            let pct = (clientX - rect.left) / rect.width;
            pct = Math.max(0, Math.min(1, pct));
            // Converte 0..1 para -maxPan..+maxPan
            return Math.round((pct * (maxPan * 2)) - maxPan);
        };

        const updatePan = (val) => {
            this.setPanValue(val, side, true);
        };

        const doResetToCenter = () => {
            cancelTip();
            updatePan(0);
            this._emitEvent('pan_reset', { side });
        };

        // Pointerdown no trilho / linha / container
        containerEl.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();

            const now = Date.now();
            didResetOnDown = false;

            // Verifica duplo clique (<= 350ms entre cliques)
            if (now - lastClickTime <= 350) {
                lastClickTime = 0;
                didResetOnDown = true;
                doResetToCenter();
                return;
            }
            lastClickTime = now;

            pressStartTime = now;
            isDragging = true;
            try { containerEl.setPointerCapture(e.pointerId); } catch (_) {}
            updatePan(getValFromClientX(e.clientX));
        });

        // Pointermove
        containerEl.addEventListener('pointermove', (e) => {
            if (!isDragging) return;
            e.preventDefault();
            updatePan(getValFromClientX(e.clientX));
        });

        // Pointerup / Pointercancel
        const handlePointerEnd = (e) => {
            if (isDragging) {
                isDragging = false;
                try { containerEl.releasePointerCapture(e.pointerId); } catch (_) {}
            }
            pressStartTime = 0;
            didResetOnDown = false;
        };

        containerEl.addEventListener('pointerup', handlePointerEnd);
        containerEl.addEventListener('pointercancel', handlePointerEnd);

        // Duplo clique nativo (dblclick)
        containerEl.addEventListener('dblclick', (e) => {
            e.preventDefault();
            e.stopPropagation();
            doResetToCenter();
        });

        // Wheel para ajuste de Pan (Scroll Vertical ou Horizontal + Suporte a Shift)
        containerEl.addEventListener('wheel', (e) => {
            e.preventDefault();
            e.stopPropagation();
            cancelTip();

            const isHorizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY);
            const dir = isHorizontal ? (e.deltaX > 0 ? 1 : -1) : (e.deltaY < 0 ? 1 : -1);
            const step = e.shiftKey ? 4 : 1; // Shift para incremento rápido

            const defaultL = -maxPan;
            const defaultR = maxPan;
            const cur = side === 'R' ? (this.config.panR !== null && this.config.panR !== undefined ? this.config.panR : defaultR)
                                     : (this.config.panL !== null && this.config.panL !== undefined ? this.config.panL : (side === 'L' ? defaultL : 0));
            const next = Math.max(-maxPan, Math.min(maxPan, cur + (dir * step)));
            updatePan(next);
            this._emitEvent('wheel', { dir, step, type: 'pan', side, value: next });
        }, { passive: false });
    }

    /**
     * Atualiza o valor do Pan e o elemento visual correspondente
     * @param {number} val -63 a +63 (ou -32 a +32)
     * @param {string|null} [side=null] 'L' | 'R' | null
     * @param {boolean} [emit=false] se deve emitir evento pan_change (default: false para evitar loops de socket)
     */
    setPanValue(val, side = null, emit = false) {
        const root = this.element;
        if (!root) return;

        const { clamped, pct, maxPan } = this._getPanMetrics(val);
        const isDual = this._isDualPan();

        if (side === 'L' && isDual) {
            this.config.panL = clamped;
            const rowL = root.querySelector('.desk-dual-pan-container .desk-pan-row:first-child');
            if (rowL) {
                const thumb = rowL.querySelector('.desk-pan-thumb');
                if (thumb) {
                    thumb.style.left = `${pct}%`;
                    thumb.style.setProperty('--pan-val', clamped);
                    thumb.style.setProperty('--pan-max', maxPan);
                }
                const label = rowL.querySelector('.pan-val-label');
                if (label) label.innerText = clamped;
            }
            if (emit) this._emitEvent('pan_change', { panL: clamped, panR: this.config.panR, side: 'L' });
        } else if (side === 'R' && isDual) {
            this.config.panR = clamped;
            const rowR = root.querySelector('.desk-dual-pan-container .desk-pan-row:last-child');
            if (rowR) {
                const thumb = rowR.querySelector('.desk-pan-thumb');
                if (thumb) {
                    thumb.style.left = `${pct}%`;
                    thumb.style.setProperty('--pan-val', clamped);
                    thumb.style.setProperty('--pan-max', maxPan);
                }
                const label = rowR.querySelector('.pan-val-label');
                if (label) label.innerText = clamped;
            }
            if (emit) this._emitEvent('pan_change', { panL: this.config.panL, panR: clamped, side: 'R' });
        } else {
            this.config.panL = clamped;
            const singleThumb = root.querySelector('.desk-pan-container .desk-pan-thumb, .desk-pan-track .desk-pan-thumb');
            if (singleThumb) {
                singleThumb.style.left = `${pct}%`;
                singleThumb.style.setProperty('--pan-val', clamped);
                singleThumb.style.setProperty('--pan-max', maxPan);
                if (clamped === 0) {
                    singleThumb.classList.add('pan-center');
                } else {
                    singleThumb.classList.remove('pan-center');
                }
            }
            if (emit) this._emitEvent('pan_change', { panL: clamped, panR: null, side: null });
        }
    }

    /**
     * Configura botão de Nudge com auto-repeat acelerado e proteção contra duplo disparo no touch
     * @private
     */
    _setupNudgeButton(btnEl, direction) {
        const isOut = this.config.type === 'mix' || this.config.type === 'bus' || this.config.type === 'bus_paired';
        const isAuxSend = this.config.type === 'aux_send' || this.config.isAuxSend === true || (this.config.customClass && this.config.customClass.includes('aux'));
        const isMacro = this.config.mode === 'macro' || (this.config.type && this.config.type.startsWith('macro'));
        const isMacroMusician = this.config.mode === 'macro_musician' || this.config.type === 'macro_musician';
        const isMacroAux = this.config.mode === 'macro_aux' || this.config.type === 'macro_aux';

        let singleStep = 0.05;
        let holdStep = 0.10;

        if (isAuxSend) {
            singleStep = 0.50;
            holdStep = 0.50;
        } else if (isMacroMusician) {
            singleStep = 0.25;
            holdStep = 0.50;
        } else if (isMacroAux || isOut) {
            singleStep = 0.10;
            holdStep = 0.20;
        } else {
            // Inputs (Mono 1-32, Pareados, ST IN), Master e Macro Técnico
            singleStep = 0.05;
            holdStep = 0.10;
        }

        const stepNudge = (stepVal) => {
            if (this.config.isDisabled || this.config.isLocked) return;
            // Blindagem: se o botão/strip saiu do DOM (sync, render, troca de tela),
            // nunca emitir novos comandos para a mesa.
            if (!this.element || !btnEl || btnEl.isConnected === false) return;
            if (isMacro) {
                // Em macros, dispara o callback e acumula delta dB apenas se algum envio ativo mudou (res !== false)
                const res = this._emitEvent('nudge', { direction, step: stepVal });
                if (res !== false) {
                    this._applyMacroDelta(direction, stepVal);
                }
            } else if (typeof this.config.callbacks.nudge === 'function') {
                this._emitEvent('nudge', { direction, step: stepVal });
            } else if (typeof this.config.callbacks.fader_change === 'function') {
                const isMaster = this.config.isMaster || this.config.type === 'master';
                const isDesktop = this.config.layout === 'desktop';
                const currentRaw = this.config.faderValue || 0;
                let newRaw = typeof getSteppedRaw === 'function' ? getSteppedRaw(currentRaw, direction, stepVal, isMaster) : Math.max(0, Math.min(1023, currentRaw + (direction * 10)));
                if (newRaw === currentRaw) {
                    if (direction > 0 && currentRaw < 1023) newRaw = currentRaw + 1;
                    else if (direction < 0 && currentRaw > 0) newRaw = currentRaw - 1;
                }
                const dbText = typeof rawToDb === 'function' ? rawToDb(newRaw, !isDesktop, isMaster) : `${newRaw}`;
                this.setFaderValue(newRaw, dbText);
                this._emitEvent('fader_change', { value: newRaw, dbText });
            } else if (typeof this.config.faderValue === 'number') {
                // Canais normais sem callback explícito: _applyNudgeStep calcula step dB correto e emite fader_change
                this._applyNudgeStep(direction, stepVal);
            } else {
                this._emitEvent('nudge', { direction, step: stepVal });
            }
        };

        let lastTriggerTime = 0;
        let nudgeSession = null;

        const stopAutoRepeat = (reason) => {
            // reason pode ser um PointerEvent (handlers locais) ou uma string de motivo
            // enviada pelo NudgeGuard ('window:pointerup', 'watchdog', 'initUI', ...)
            if (reason && reason.cancelable) reason.preventDefault();

            if (this.nudgeTimer) {
                clearTimeout(this.nudgeTimer);
                this.nudgeTimer = null;
            }
            if (this.nudgeInterval) {
                clearTimeout(this.nudgeInterval);
                this.nudgeInterval = null;
            }
            if (nudgeSession) nudgeSession.disarm();
            if (this._activeNudgeStops) this._activeNudgeStops.delete(stopAutoRepeat);

            if (this._lastNudgeResetTimer) clearTimeout(this._lastNudgeResetTimer);
            this._lastNudgeResetTimer = setTimeout(() => {
                this._lastNudgeRaw = null;
                this._lastNudgeResetTimer = null;
            }, 200);
        };

        // Registro no guard global + watchdog de 10 s (teto contínuo de hold).
        if (typeof window !== 'undefined' && window.NudgeGuard && typeof window.NudgeGuard.createAutoRepeat === 'function') {
            nudgeSession = window.NudgeGuard.createAutoRepeat({ stop: stopAutoRepeat, maxMs: 10000 });
        }

        const startAutoRepeat = (e) => {
            if (e) {
                if (e.cancelable) e.preventDefault();
                e.stopPropagation();
            }
            if (this.config.isDisabled || this.config.isLocked) return;
            if (!btnEl || btnEl.isConnected === false) return;

            // Cancela qualquer loop anterior deste mesmo botão/strip antes de iniciar
            // outro (corrige vazamento de this.nudgeInterval entre dois pointerdown).
            stopAutoRepeat();

            const now = Date.now();
            if (now - lastTriggerTime < 80) return; // Anti-bounce / anti-duplo-toque
            lastTriggerTime = now;

            if (this._activeNudgeStops) this._activeNudgeStops.add(stopAutoRepeat);
            if (nudgeSession) nudgeSession.arm();

            // Toque inicial com singleStep (0.05 dB nos inputs)
            stepNudge(singleStep);

            let delay = 140;
            const minDelay = 30;

            const repeat = () => {
                // Blindagem: para imediatamente se o strip/botão saiu do DOM ou foi travado
                if (!this.element || !btnEl || btnEl.isConnected === false || this.config.isDisabled || this.config.isLocked) {
                    stopAutoRepeat('detached');
                    return;
                }
                // Hold contínuo com holdStep (0.10 dB nos inputs)
                stepNudge(holdStep);
                delay = Math.max(minDelay, delay * 0.82);
                this.nudgeInterval = setTimeout(repeat, delay);
            };

            this.nudgeTimer = setTimeout(() => {
                this.nudgeTimer = null;
                repeat();
            }, 260);
        };

        btnEl.addEventListener('pointerdown', startAutoRepeat);
        btnEl.addEventListener('pointerup', stopAutoRepeat);
        btnEl.addEventListener('pointerleave', stopAutoRepeat);
        btnEl.addEventListener('pointercancel', stopAutoRepeat);
        btnEl.addEventListener('contextmenu', (e) => e.preventDefault());
        btnEl.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
    }

    /**
     * Reseta imediatamente o visor de Delta dB do Macro Fader para '--'
     */
    resetDelta() {
        this.deltaDbVal = 0;
        if (this.deltaResetTimer) {
            clearTimeout(this.deltaResetTimer);
            this.deltaResetTimer = null;
        }
        if (this.elements.deltaDisplay) {
            this.elements.deltaDisplay.innerText = '--';
            this.elements.deltaDisplay.classList.remove('macro-db-active');
        }
    }

    /**
     * Aplica incremento/decremento de Delta dB acumulado no visor de Macro Fader e mantém por 5 segundos
     * @private
     */
    _applyMacroDelta(direction, step) {
        this.deltaDbVal += (direction * step);
        if (this.elements.deltaDisplay) {
            const sign = this.deltaDbVal > 0 ? '+' : '';
            this.elements.deltaDisplay.innerText = `${sign}${this.deltaDbVal.toFixed(2)} dB`;
            this.elements.deltaDisplay.classList.add('macro-db-active');
        }

        if (this.deltaResetTimer) clearTimeout(this.deltaResetTimer);
        this.deltaResetTimer = setTimeout(() => {
            this.resetDelta();
        }, 5000);
    }

    /**
     * Aplica um incremento/decremento de dB no fader e recalcula raw/db
     * @private
     */
    _applyNudgeStep(direction, stepDb) {
        const isMaster = this.config.isMaster || this.config.type === 'master';
        const isDesktop = this.config.layout === 'desktop';
        const currentRaw = this.config.faderValue !== null && this.config.faderValue !== undefined ? this.config.faderValue : 0;

        // Guard anti-echo: se o mixer sobrescreveu o valor desde o último nudge,
        // restaura para o valor que nós calculamos e recalcula a partir dele
        if (this._lastNudgeRaw !== null && currentRaw !== this._lastNudgeRaw) {
            this.config.faderValue = this._lastNudgeRaw;
            this._lastNudgeRaw = null;
            return this._applyNudgeStep(direction, stepDb);
        }

        // Proteção de limites
        if (currentRaw <= 0 && direction < 0) return;
        if (currentRaw >= 1023 && direction > 0) return;

        let newRaw;
        if (typeof getSteppedRaw === 'function') {
            newRaw = getSteppedRaw(currentRaw, direction, stepDb, isMaster);
        } else {
            newRaw = Math.max(0, Math.min(1023, currentRaw + (direction > 0 ? 1 : -1)));
        }

        // Garante que houve mudança de pelo menos 1 unidade raw
        if (newRaw === currentRaw) {
            if (direction > 0 && currentRaw < 1023) newRaw = currentRaw + 1;
            else if (direction < 0 && currentRaw > 0) newRaw = currentRaw - 1;
        }

        if (newRaw === currentRaw) return;

        const newDbText = typeof rawToDb === 'function' ? rawToDb(newRaw, !isDesktop, isMaster) : `${newRaw}`;

        // Atualiza o componente local
        this.setFaderValue(newRaw, newDbText);
        this._lastNudgeRaw = newRaw;

        // Bloqueia updateUI/MainView.updateChannel por 200ms para impedir echo
        if (typeof window !== 'undefined') {
            window._nudgeBlockUntil = Date.now() + 200;
        }

        // Atualiza o estado global diretamente
        const ch = this.config.evtCh !== undefined ? this.config.evtCh : this.config.id;
        if (typeof channelStates !== 'undefined' && typeof ch === 'number') {
            if (channelStates[ch]) channelStates[ch].value = newRaw;
        } else if (typeof masterState !== 'undefined' && (ch === 'master' || this.config.isMaster)) {
            masterState.value = newRaw;
        }

        // Envia ao mixer
        if (typeof appReady !== 'undefined' && appReady && typeof socket !== 'undefined') {
            let typeFader = 'kInputFader/kFader';
            if (isMaster) typeFader = 'kStereoFader/kFader';
            else if ((typeof musicianMode !== 'undefined' && musicianMode || typeof technicianMixMode !== 'undefined' && technicianMixMode) && typeof ch === 'number' && ch < 32) {
                typeFader = `kInputAUX/kAUX${activeMix}Level`;
            } else if (typeof ch === 'string' && ch.startsWith('m')) typeFader = 'kAUXFader/kFader';
            else if (typeof ch === 'string' && ch.startsWith('b')) typeFader = 'kBusFader/kFader';

            let emitCh = ch;
            if (isMaster) emitCh = 0;
            else if (typeof ch === 'string') emitCh = parseInt(ch.substring(1));

            socket.emit('control', { type: typeFader, channel: emitCh, value: newRaw });
        }
    }

    /**
     * Atualiza o valor do fader e a posição do thumb
     * @param {number} val 0 a 1023
     * @param {string} [dbText] Texto em dB opcional (se omitido, calcula automaticamente)
     * @param {boolean} [fromExternal=false] Se a atualização veio de evento externo (socket/midi)
     */
    setFaderValue(val, dbText, fromExternal = false) {
        if (fromExternal && this.isDragging) return;

        this.config.faderValue = val;
        const normalized = Math.max(0, Math.min(1, val / 1023));

        if (this.elements.faderThumb) {
            this.elements.faderThumb.style.setProperty('--fader-pos', normalized.toFixed(4));
        }

        if (this.elements.dbReadout) {
            if (dbText !== undefined) {
                this.elements.dbReadout.innerText = dbText;
            } else if (typeof rawToDb === 'function') {
                const isMaster = this.config.isMaster || this.config.type === 'master';
                const isDesktop = this.config.layout === 'desktop';
                this.elements.dbReadout.innerText = rawToDb(val, !isDesktop, isMaster);
            }
        }
    }

    /**
     * Verifica e ativa animação de marquee caso o texto de patch extrapole a largura disponível
     * @private
     */
    _checkMarquee() {
        if (!this.elements.patchArea || !this.elements.patchText) return;
        const area = this.elements.patchArea;
        const text = this.elements.patchText;

        text.classList.remove('is-overflowing');
        area.classList.remove('has-overflow');
        text.style.removeProperty('--marquee-dist');

        const scrollW = text.scrollWidth;
        const clientW = area.clientWidth;

        if (scrollW > clientW && clientW > 0) {
            const availableW = Math.max(10, clientW - 8);
            const overflowPx = scrollW - availableW + 4;
            text.style.setProperty('--marquee-dist', `-${overflowPx}px`);
            area.classList.add('has-overflow');
            text.classList.add('is-overflowing');
        }
    }

    /**
     * Define o estado do botão ON
     * @param {boolean} state
     */
    setOnState(state) {
        this.config.onState = !!state;
        if (this.elements.onBtn) {
            this.elements.onBtn.classList.toggle('active', this.config.onState);
            this.elements.onBtn.classList.toggle('on-active', this.config.onState);
        }
        if (this.element) {
            this.element.classList.toggle('is-on', this.config.onState);
            this.element.classList.toggle('desk-on-bg', this.config.onState);
            const labelWrapper = this.element.querySelector('.desk-label-wrapper');
            if (labelWrapper) {
                labelWrapper.classList.toggle('label-on', this.config.onState);
            }
        }
    }

    /**
     * Define o estado do botão SOLO
     * @param {boolean} state
     */
    setSoloState(state) {
        this.config.soloState = !!state;
        if (this.elements.soloBtn) {
            this.elements.soloBtn.classList.toggle('active', this.config.soloState);
            this.elements.soloBtn.classList.toggle('solo-active', this.config.soloState);
        }
    }

    /**
     * Define o estado PRE ou POST do botão de envio auxiliar
     * @param {string|boolean} mode 'PRE' | 'POST' ou boolean (true=PRE)
     */
    setPrePost(mode) {
        const modeStr = (typeof mode === 'boolean') ? (mode ? 'PRE' : 'POST') : String(mode).toUpperCase();
        this.config.prePost = modeStr;
        if (this.elements.btnPre) {
            this.elements.btnPre.innerText = modeStr;
            this.elements.btnPre.className = (this.config.layout === 'mobile' ? 'mobile-btn-pre' : 'btn-pre-post') + ' ' + modeStr.toLowerCase();
            this.elements.btnPre.title = modeStr === 'PRE' ? 'PRE (Pre-Fader)' : 'POST (Post-Fader)';
        }
    }

    /**
     * Atualiza o nome exibido no visor OLED do canal
     * @param {string} name
     */
    setName(name) {
        const upperName = (name || '').toUpperCase();
        this.config.name = upperName;
        if (this.elements.nameDisplay) {
            this.elements.nameDisplay.innerText = upperName;
            this.elements.nameDisplay.title = upperName;
        }
    }

    /**
     * Helper universal para gestos Mobile (Touch + Pointer): Long-Press e Double-Tap
     * @private
     */
    _bindGesture(el, onLongPress, onDoubleTap) {
        if (!el) return;

        let timer = null;
        let startX = 0;
        let startY = 0;
        let lastTap = 0;
        let active = false;
        let suppressNextClick = false;
        let suppressClickResetTimer = null;

        const isThumbEvent = (target) => {
            if (!target) return false;
            return !!(target.closest && target.closest('.mobile-fader-thumb, .desk-fader-thumb'));
        };

        const onStart = (clientX, clientY, target) => {
            if (isThumbEvent(target)) return;

            suppressNextClick = false;
            if (suppressClickResetTimer) {
                clearTimeout(suppressClickResetTimer);
                suppressClickResetTimer = null;
            }

            startX = clientX;
            startY = clientY;
            active = true;

            const now = Date.now();
            if (onDoubleTap && (now - lastTap <= 350)) {
                lastTap = 0;
                if (timer) { clearTimeout(timer); timer = null; }
                active = false;
                setTimeout(onDoubleTap, 50);
                return;
            }
            lastTap = now;

            if (timer) clearTimeout(timer);
            if (onLongPress) {
                timer = setTimeout(() => {
                    timer = null;
                    if (active) {
                        active = false;
                        suppressNextClick = true;
                        if (suppressClickResetTimer) clearTimeout(suppressClickResetTimer);
                        suppressClickResetTimer = setTimeout(() => {
                            suppressNextClick = false;
                            suppressClickResetTimer = null;
                        }, 800);
                        onLongPress();
                    }
                }, 500);
            }
        };

        const onMove = (clientX, clientY) => {
            if (!active || !timer) return;
            if (Math.hypot(clientX - startX, clientY - startY) > 10) {
                clearTimeout(timer);
                timer = null;
                active = false;
            }
        };

        const onEnd = () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            active = false;
        };

        // Eventos Touch Nativos
        el.addEventListener('touchstart', (e) => {
            if (e.touches && e.touches[0]) {
                onStart(e.touches[0].clientX, e.touches[0].clientY, e.target);
            }
        }, { passive: true });

        el.addEventListener('touchmove', (e) => {
            if (e.touches && e.touches[0]) {
                onMove(e.touches[0].clientX, e.touches[0].clientY);
            }
        }, { passive: true });

        el.addEventListener('touchend', onEnd, { passive: true });
        el.addEventListener('touchcancel', onEnd, { passive: true });

        // Eventos Pointer (Desktop / Mouse / Caneta)
        el.addEventListener('pointerdown', (e) => {
            if (e.pointerType === 'touch') return; // Evita duplicidade com touch
            if (e.button && e.button !== 0) return;
            onStart(e.clientX, e.clientY, e.target);
        });

        el.addEventListener('pointermove', (e) => {
            if (e.pointerType === 'touch') return;
            onMove(e.clientX, e.clientY);
        });

        el.addEventListener('pointerup', (e) => {
            if (e.pointerType === 'touch') return;
            onEnd();
        });
        el.addEventListener('pointercancel', (e) => {
            if (e.pointerType === 'touch') return;
            onEnd();
        });
        el.addEventListener('pointerleave', (e) => {
            if (e.pointerType === 'touch') return;
            onEnd();
        });

        el.addEventListener('click', (e) => {
            if (!suppressNextClick) return;
            suppressNextClick = false;
            if (suppressClickResetTimer) {
                clearTimeout(suppressClickResetTimer);
                suppressClickResetTimer = null;
            }
            e.preventDefault();
            e.stopImmediatePropagation();
        }, true);
    }

    /**
     * Configura os eventos e gestos no overlay de travamento (Desktop vs Mobile)
     * @private
     */
    _getActionTarget() {
        const cfg = this.config;
        if (cfg.actionTarget !== undefined && cfg.actionTarget !== null) return cfg.actionTarget;
        if (cfg.type === 'aux_send') {
            const auxNum = typeof cfg.id === 'number'
                ? cfg.id
                : (typeof cfg.id === 'string' && cfg.id.startsWith('aux_') ? parseInt(cfg.id.slice(4), 10) : NaN);
            if (!isNaN(auxNum) && auxNum >= 1 && auxNum <= 8) return 35 + auxNum;
        }
        return cfg.evtCh;
    }

    /**
     * Abre o modal unificado de operações do canal (ou emite callback customizado)
     * @param {string} [source='slot'] Origem da interação ('slot', 'badge', 'contextmenu', 'longpress', 'overlay_longpress', 'overlay_doubletap')
     * @private
     */
    _openChannelActions(source = 'slot') {
        if (typeof musicianMode !== 'undefined' && musicianMode) return;
        const actionTarget = this._getActionTarget();

        if (typeof this.config.callbacks.actions_click === 'function') {
            this._emitEvent('actions_click', {
                channel: actionTarget,
                isLocked: this.config.isLocked,
                target: source
            });
            return;
        }

        if (typeof this.config.callbacks.lock_click === 'function') {
            this._emitEvent('lock_click', {
                channel: actionTarget,
                isLocked: this.config.isLocked,
                target: source
            });
            return;
        }

        if (window.ChannelActionsModal && typeof window.ChannelActionsModal.open === 'function') {
            window.ChannelActionsModal.open(actionTarget);
        } else if (window.ChannelLock && typeof window.ChannelLock.openActionsModal === 'function') {
            window.ChannelLock.openActionsModal(actionTarget);
        } else if (typeof window.openChannelActionsModal === 'function') {
            const lockId = typeof window.getChannelLockId === 'function' ? window.getChannelLockId(actionTarget) : null;
            if (lockId) window.openChannelActionsModal(lockId);
        }
    }

    _bindLockOverlayInteraction(overlay) {
        if (!overlay) return;

        if (this.config.layout === 'desktop') {
            const badge = overlay.querySelector('.lock-badge-btn') || overlay;
            badge.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this._openChannelActions('badge');
            });
        } else {
            // SOMENTE MOBILE: Long-Press (> 500ms) e Double-Tap (<= 350ms) para exibir o modal de operações
            this._bindGesture(
                overlay,
                () => this._openChannelActions('overlay_longpress'),
                () => this._openChannelActions('overlay_doubletap')
            );
        }
    }

    /**
     * Atualiza dinamicamente o estado de travamento (lock) do canal
     * @param {boolean} isLocked
     */
    setLockState(isLocked) {
        this.config.isLocked = !!isLocked;
        const root = this.element;
        if (!root) return;

        root.classList.toggle('is-locked', !!isLocked);
        root.classList.toggle('channel-locked', !!isLocked);

        if (this.elements.lockSlot) {
            this.elements.lockSlot.innerHTML = this._getHeaderActionIconHTML(!!isLocked);
            const actionTitle = isLocked ? 'Canal Travado — Operações do Canal' : 'Operações do Canal';
            this.elements.lockSlot.title = actionTitle;
            this.elements.lockSlot.setAttribute('aria-label', actionTitle);
        }

        let overlay = root.querySelector('.desk-lock-overlay, .mobile-lock-overlay');
        if (isLocked) {
            if (!overlay) {
                overlay = document.createElement('div');
                overlay.className = this.config.layout === 'desktop' ? 'desk-lock-overlay' : 'mobile-lock-overlay';
                overlay.innerHTML = `<div class="lock-badge-btn" title="Toque para destravar">🔒</div>`;
                this._bindLockOverlayInteraction(overlay);
                root.appendChild(overlay);
            }
        } else {
            if (overlay) overlay.remove();
        }
    }

    /**
     * Atualiza o texto do badge de Patch I/O e recalcula o marquee
     * @param {string} patchText
     */
    setPatch(patchText) {
        this.config.patch = patchText;
        if (this.elements.patchText) {
            this.elements.patchText.innerText = patchText || '';
            this.elements.patchText.title = patchText || '';
            this._checkMarquee();
        } else if (this.config.layout === 'mobile' && this.elements.dbReadout && patchText) {
            // Se o elemento mobile-patch-readout ainda não existia no DOM (patch era vazio), cria dinamicamente
            const patchEl = document.createElement('div');
            patchEl.className = 'mobile-patch-readout';
            patchEl.title = patchText;
            patchEl.innerText = patchText;
            this.elements.dbReadout.insertAdjacentElement('afterend', patchEl);
            this.elements.patchText = patchEl;
            this.elements.mobilePatch = patchEl;
        }
    }

    /**
     * Alias para setPatch
     * @param {string} patchText
     */
    setPatchText(patchText) {
        this.setPatch(patchText);
    }

    /**
     * Recalcula dinamicamente o patch do canal e atualiza o badge/marquee
     * @returns {string} Novo texto de patch aplicado
     */
    refreshPatch() {
        const targetCh = (this.config.evtCh !== undefined && this.config.evtCh !== null) ? this.config.evtCh : this.config.id;
        const txt = ChannelStrip.resolvePatch(targetCh, this.config.type, this.config.isPaired, this.config.partnerId);
        this.setPatchText(txt);
        return txt;
    }

    /**
     * Atualiza níveis do medidor VU e dispara Peak Hold quando >= 98%
     * @param {number} levelL 0 a 100
     * @param {number} levelR 0 a 100
     */
    setMeterLevel(levelL, levelR = levelL) {
        const pL = Math.max(0, Math.min(100, levelL));
        const pR = Math.max(0, Math.min(100, levelR));
        const isPeak = pL >= 98 || pR >= 98;

        const clipL = `inset(${100 - pL}% 0 0 0)`;
        const clipR = `inset(${100 - pR}% 0 0 0)`;

        if (this.config.layout === 'desktop') {
            if (this.elements.vuL) this.elements.vuL.style.clipPath = clipL;
            if (this.elements.vuR) this.elements.vuR.style.clipPath = clipR;
            if (isPeak) {
                this._triggerDesktopPeak();
            }
        } else {
            // Mobile (Cortina de fundo integral)
            if (this.elements.vuL) this.elements.vuL.style.clipPath = clipL;
            if (this.elements.vuR) this.elements.vuR.style.clipPath = clipR;
            if (isPeak) {
                this._triggerMobilePeakGlow();
            }
        }
    }

    /**
     * Dispara Peak Hold de 1000ms no LED circular Desktop
     * @private
     */
    _triggerDesktopPeak() {
        const peakL = this.elements.peakL;
        const peakR = this.elements.peakR;

        if (peakL) peakL.classList.add('active');
        if (peakR) peakR.classList.add('active');

        if (this.peakHoldTimerL) clearTimeout(this.peakHoldTimerL);
        this.peakHoldTimerL = setTimeout(() => {
            if (peakL) peakL.classList.remove('active');
            if (peakR) peakR.classList.remove('active');
        }, 1000);
    }

    /**
     * Dispara contorno Peak Glow de 1000ms no Mobile
     * @private
     */
    _triggerMobilePeakGlow() {
        if (!this.element) return;
        this.element.classList.add('peak-glow');

        if (this.peakHoldTimerL) clearTimeout(this.peakHoldTimerL);
        this.peakHoldTimerL = setTimeout(() => {
            if (this.element) this.element.classList.remove('peak-glow');
        }, 1000);
    }

    /**
     * Dispara callbacks de eventos registrados
     * @private
     */
    _emitEvent(eventName, payload) {
        let result;
        if (typeof this.config.callbacks[eventName] === 'function') {
            result = this.config.callbacks[eventName](payload, this);
        }
        const customEvent = new CustomEvent(`strip:${eventName}`, {
            detail: Object.assign({ id: this.config.id, ch: this.config.evtCh }, payload),
            bubbles: true
        });
        if (this.element) this.element.dispatchEvent(customEvent);
        return result;
    }

    /**
     * Cleanup method — removes DOM element, clears timers, and nullifies references.
     * Safe to call multiple times.
     */
    destroy() {
        // Interrompe qualquer auto-repeat (+/-) ainda armado neste strip.
        // Cada stop limpa seus timers, desarma a sessão do NudgeGuard e se desregistra.
        if (this._activeNudgeStops && this._activeNudgeStops.size > 0) {
            const stops = Array.from(this._activeNudgeStops);
            this._activeNudgeStops.clear();
            for (const stopFn of stops) {
                try {
                    stopFn('destroy');
                } catch (err) {
                    console.error('[ChannelStrip] Falha ao interromper nudge no destroy:', err);
                }
            }
        }

        // Clear all timers
        if (this.peakHoldTimerL) {
            clearTimeout(this.peakHoldTimerL);
            this.peakHoldTimerL = null;
        }
        if (this.peakHoldTimerR) {
            clearTimeout(this.peakHoldTimerR);
            this.peakHoldTimerR = null;
        }
        if (this.deltaResetTimer) {
            clearTimeout(this.deltaResetTimer);
            this.deltaResetTimer = null;
        }
        if (this.nudgeTimer) {
            clearTimeout(this.nudgeTimer);
            this.nudgeTimer = null;
        }
        if (this.nudgeInterval) {
            clearTimeout(this.nudgeInterval);
            this.nudgeInterval = null;
        }
        if (this._lastNudgeResetTimer) {
            clearTimeout(this._lastNudgeResetTimer);
            this._lastNudgeResetTimer = null;
        }

        // Reset interaction state
        this.isDragging = false;
        this._lastNudgeRaw = null;

        // Remove DOM element if present
        if (this.element && this.element.parentNode) {
            this.element.parentNode.removeChild(this.element);
        }

        this.element = null;
        this.elements = {};
    }

    /**
     * Resolve o nome do canal a partir da fonte da verdade (window.resolvedNames ou estados locais)
     * @param {number|string} ch Índice ou identificador do canal
     * @param {string} type Tipo do strip
     * @param {string} fallback Nome padrão caso nenhum seja encontrado
     * @returns {string} Nome em MAIÚSCULO
     */
    static resolveName(ch, type = 'input', fallback = '') {
        let rawCh = ch;
        if (typeof rawCh === 'string') {
            if (rawCh.startsWith('mini_')) rawCh = rawCh.replace('mini_', '');
            if (rawCh.startsWith('ch_')) rawCh = rawCh.replace('ch_', '');
            if (rawCh.includes(',')) rawCh = rawCh.split(',')[0].trim();
            if (!isNaN(parseInt(rawCh, 10)) && !rawCh.startsWith('m') && !rawCh.startsWith('b') && !rawCh.startsWith('st') && rawCh !== 'master') {
                rawCh = parseInt(rawCh, 10);
            }
        }

        // AUX SEND
        if (type === 'aux_send') {
            let aIdx = ch;
            if (typeof aIdx === 'string' && aIdx.includes(',')) {
                aIdx = parseInt(aIdx.split(',')[1].trim(), 10) || 1;
            } else if (typeof aIdx === 'string') {
                aIdx = parseInt(aIdx, 10) || 1;
            }
            const gId = 35 + aIdx;
            if (window.resolvedNames && window.resolvedNames[gId] && typeof window.resolvedNames[gId].name === 'string') {
                return window.resolvedNames[gId].name.toUpperCase();
            }
            if (typeof mixesState !== 'undefined' && mixesState[gId - 36] && mixesState[gId - 36].name) {
                return mixesState[gId - 36].name.toUpperCase();
            }
            return (fallback || ('AUX ' + aIdx)).toUpperCase();
        }

        // Master
        if (type === 'master' || rawCh === 52 || rawCh === 'master') {
            if (window.resolvedNames && window.resolvedNames[52] && typeof window.resolvedNames[52].name === 'string') {
                return window.resolvedNames[52].name.toUpperCase();
            }
            if (typeof masterState !== 'undefined' && masterState.name) {
                return masterState.name.toUpperCase();
            }
            return (fallback || 'ST').toUpperCase();
        }

        // ST IN (60 a 67, st0 a st3)
        if (type === 'st_in' || type === 'stIn' || (typeof rawCh === 'number' && rawCh >= 60 && rawCh <= 67) || (typeof rawCh === 'string' && rawCh.startsWith('st'))) {
            let sIdx = 0;
            let logicCh = 60;
            if (typeof rawCh === 'string' && rawCh.startsWith('st')) {
                sIdx = parseInt(rawCh.substring(2), 10) || 0;
                logicCh = 60 + (sIdx * 2);
            } else if (typeof rawCh === 'number' && rawCh >= 60 && rawCh <= 67) {
                sIdx = Math.floor((rawCh - 60) / 2);
                logicCh = rawCh;
            } else if (typeof rawCh === 'number') {
                sIdx = rawCh;
                logicCh = 60 + (sIdx * 2);
            }
            if (window.resolvedNames && window.resolvedNames[logicCh] && typeof window.resolvedNames[logicCh].name === 'string') {
                return window.resolvedNames[logicCh].name.toUpperCase();
            }
            if (typeof stInState !== 'undefined' && stInState[sIdx] && stInState[sIdx].name) {
                return stInState[sIdx].name.toUpperCase();
            }
            return (fallback || ('ST IN ' + (sIdx + 1))).toUpperCase();
        }

        // MIX (36 a 43, m0 a m7)
        if (type === 'mix' || type === 'output' || type === 'output_paired' || (typeof rawCh === 'number' && rawCh >= 36 && rawCh <= 43) || (typeof rawCh === 'string' && rawCh.startsWith('m'))) {
            let mIdx = 0;
            let gId = 36;
            if (typeof rawCh === 'string' && rawCh.startsWith('m')) {
                mIdx = parseInt(rawCh.substring(1), 10) || 0;
                gId = 36 + mIdx;
            } else if (typeof rawCh === 'number' && rawCh >= 36 && rawCh <= 43) {
                mIdx = rawCh - 36;
                gId = rawCh;
            } else if (typeof rawCh === 'number') {
                mIdx = rawCh;
                gId = 36 + mIdx;
            }
            if (window.resolvedNames && window.resolvedNames[gId] && typeof window.resolvedNames[gId].name === 'string') {
                return window.resolvedNames[gId].name.toUpperCase();
            }
            if (typeof mixesState !== 'undefined' && mixesState[mIdx] && mixesState[mIdx].name) {
                return mixesState[mIdx].name.toUpperCase();
            }
            return (fallback || ('MIX ' + (mIdx + 1))).toUpperCase();
        }

        // BUS (44 a 51, b0 a b7)
        if (type === 'bus' || type === 'bus_paired' || (typeof rawCh === 'number' && rawCh >= 44 && rawCh <= 51) || (typeof rawCh === 'string' && rawCh.startsWith('b'))) {
            let bIdx = 0;
            let gId = 44;
            if (typeof rawCh === 'string' && rawCh.startsWith('b')) {
                bIdx = parseInt(rawCh.substring(1), 10) || 0;
                gId = 44 + bIdx;
            } else if (typeof rawCh === 'number' && rawCh >= 44 && rawCh <= 51) {
                bIdx = rawCh - 44;
                gId = rawCh;
            } else if (typeof rawCh === 'number') {
                bIdx = rawCh;
                gId = 44 + bIdx;
            }
            if (window.resolvedNames && window.resolvedNames[gId] && typeof window.resolvedNames[gId].name === 'string') {
                return window.resolvedNames[gId].name.toUpperCase();
            }
            if (typeof busesState !== 'undefined' && busesState[bIdx] && busesState[bIdx].name) {
                return busesState[bIdx].name.toUpperCase();
            }
            return (fallback || ('BUS ' + (bIdx + 1))).toUpperCase();
        }

        // Inputs 0 a 31
        const chNum = (typeof rawCh === 'number') ? rawCh : parseInt(rawCh, 10);
        if (!isNaN(chNum)) {
            if (window.resolvedNames && window.resolvedNames[chNum] && typeof window.resolvedNames[chNum].name === 'string') {
                return window.resolvedNames[chNum].name.toUpperCase();
            }
            const cs = window.channelStates || (typeof channelStates !== 'undefined' ? channelStates : null);
            if (cs && cs[chNum] && cs[chNum].name) {
                return cs[chNum].name.toUpperCase();
            }
            return (fallback || ('CH ' + (chNum + 1))).toUpperCase();
        }

        return (fallback || '').toUpperCase();
    }

    /**
     * Deduz a faixa de cor canônica da Yamaha com base no canal e tipo
     * @param {number|string} ch Índice ou identificador do canal
     * @param {string} type Tipo do strip
     * @param {boolean} isPaired Se o canal é parte de par estéreo
     * @returns {string} 'blue' | 'green' | 'paired_green' | 'amber' | 'cyan' | 'wine' | 'macro_silver'
     */
    static resolveColorBand(ch, type = 'input', isPaired = false) {
        if (type === 'master' || ch === 52 || ch === 'master') return 'wine';
        if (type === 'macro' || type === 'macro_aux' || type === 'macro_musician') return 'macro_silver';
        if (type === 'mix' || type === 'output' || type === 'output_paired' || type === 'mix_paired') return 'amber';
        if (type === 'bus' || type === 'bus_paired') return 'cyan';
        if (type === 'st_in' || type === 'stIn') return 'st_in';
        if (type === 'aux_send') return 'purple';

        let rawCh = ch;
        if (typeof rawCh === 'string') {
            if (rawCh.startsWith('mini_')) rawCh = rawCh.replace('mini_', '');
            if (rawCh.startsWith('ch_')) rawCh = rawCh.replace('ch_', '');
            if (rawCh.startsWith('m')) return 'amber';
            if (rawCh.startsWith('b')) return 'cyan';
            if (rawCh.startsWith('st')) return 'st_in';
            if (rawCh.includes(',')) rawCh = rawCh.split(',')[0].trim();
            rawCh = parseInt(rawCh, 10);
        }

        if (typeof rawCh === 'number' && !isNaN(rawCh)) {
            if (rawCh >= 36 && rawCh <= 43) return 'amber';
            if (rawCh >= 44 && rawCh <= 51) return 'cyan';
            if (rawCh >= 60 && rawCh <= 67) return 'st_in';
            if (rawCh === 52) return 'wine';
            if (isPaired) return 'paired_green';
            return rawCh < 16 ? 'blue' : 'green';
        }

        return isPaired ? 'paired_green' : 'blue';
    }

    /**
     * Deduz o título / numeração exibido no topo do card
     * @param {number|string} ch
     * @param {string} type
     * @param {boolean} isPaired
     * @param {number|null} partnerId
     * @returns {string}
     */
    static resolveTitle(ch, type = 'input', isPaired = false, partnerId = null) {
        if (type === 'master' || ch === 52 || ch === 'master') return 'MASTER';
        if (type === 'macro') return 'MACRO';
        if (type === 'macro_aux') return 'AUX';
        if (type === 'macro_musician') return 'GERAL';
        if (type === 'aux_send') {
            let aIdx = ch;
            if (typeof aIdx === 'string' && aIdx.includes(',')) aIdx = aIdx.split(',')[1].trim();
            return 'AUX ' + aIdx;
        }

        let rawCh = ch;
        if (typeof rawCh === 'string') {
            if (rawCh.startsWith('mini_')) rawCh = rawCh.replace('mini_', '');
            if (rawCh.startsWith('ch_')) rawCh = rawCh.replace('ch_', '');
            if (rawCh.startsWith('m')) {
                const idx = parseInt(rawCh.substring(1), 10);
                return isPaired ? ('MIX ' + (idx + 1) + ' + ' + (idx + 2)) : ('MIX ' + (idx + 1));
            }
            if (rawCh.startsWith('b')) {
                const idx = parseInt(rawCh.substring(1), 10);
                return isPaired ? ('BUS ' + (idx + 1) + ' + ' + (idx + 2)) : ('BUS ' + (idx + 1));
            }
            if (rawCh.startsWith('st')) {
                const idx = parseInt(rawCh.substring(2), 10);
                return 'ST IN ' + (idx + 1);
            }
            rawCh = parseInt(rawCh, 10);
        }

        if (typeof rawCh === 'number') {
            if (rawCh >= 36 && rawCh <= 43) {
                const mIdx = rawCh - 36;
                return isPaired ? ('MIX ' + (mIdx + 1) + ' + ' + (mIdx + 2)) : ('MIX ' + (mIdx + 1));
            }
            if (rawCh >= 44 && rawCh <= 51) {
                const bIdx = rawCh - 44;
                return isPaired ? ('BUS ' + (bIdx + 1) + ' + ' + (bIdx + 2)) : ('BUS ' + (bIdx + 1));
            }
            if (rawCh >= 60 && rawCh <= 67) {
                const sIdx = Math.floor((rawCh - 60) / 2);
                return 'ST IN ' + (sIdx + 1);
            }
            if (isPaired) {
                const partner = partnerId !== null && partnerId !== undefined ? partnerId : (rawCh + 1);
                return (rawCh + 1) + ' + ' + (partner + 1);
            }
            return '' + (rawCh + 1);
        }

        return String(ch);
    }

    /**
     * Resolve o texto de Patch I/O diretamente do PatchRegistry para qualquer canal da 01V96
     * @param {number|string} ch Índice ou identificador do canal
     * @param {string} type Tipo do strip ('input', 'input_paired', 'mix', 'bus', 'st_in', 'stIn', 'master')
     * @param {boolean} isPaired Se o canal está pareado
     * @param {number|null} partnerId Canal parceiro se pareado
     * @returns {string} Texto formatado do Patch (ex: 'AD 1', 'AD 1/2', 'OMNI 1', 'OMNI 1/2', etc.)
     */
    static resolvePatch(ch, type = 'input', isPaired = false, partnerId = null) {
        let rawCh = ch;
        if (typeof rawCh === 'string') {
            if (rawCh.startsWith('mini_')) rawCh = rawCh.replace('mini_', '');
            if (rawCh.startsWith('ch_')) rawCh = rawCh.replace('ch_', '');
            if (!isNaN(parseInt(rawCh, 10)) && !rawCh.startsWith('m') && !rawCh.startsWith('b') && !rawCh.startsWith('st') && rawCh !== 'master') {
                rawCh = parseInt(rawCh, 10);
            }
        }

        // 0. AUX SEND
        if (type === 'aux_send') {
            let aIdx = ch;
            if (typeof aIdx === 'string' && aIdx.includes(',')) {
                aIdx = parseInt(aIdx.split(',')[1].trim(), 10) || 1;
            } else if (typeof aIdx === 'string') {
                aIdx = parseInt(aIdx, 10) || 1;
            }
            const mIdx = aIdx - 1;
            if (window.PatchRegistry && typeof window.PatchRegistry.getMixOutput === 'function') {
                return window.PatchRegistry.getMixOutput(mIdx);
            }
            return 'OMNI ' + (mIdx + 1);
        }

        // 1. MASTER STEREO (52 ou 'master')
        if (type === 'master' || rawCh === 52 || rawCh === 'master') {
            if (window.PatchRegistry && typeof window.PatchRegistry.getStereoOutput === 'function') {
                return window.PatchRegistry.getStereoOutput();
            }
            return 'OMNI 1/2';
        }

        // 2. ST IN (60 a 67, st0 a st3)
        if (type === 'st_in' || type === 'stIn' || (typeof rawCh === 'number' && rawCh >= 60 && rawCh <= 67) || (typeof rawCh === 'string' && rawCh.startsWith('st'))) {
            let sIdx = 0;
            let logicCh = 60;
            if (typeof rawCh === 'string' && rawCh.startsWith('st')) {
                sIdx = parseInt(rawCh.substring(2), 10) || 0;
                logicCh = 60 + (sIdx * 2);
            } else if (typeof rawCh === 'number' && rawCh >= 60 && rawCh <= 67) {
                sIdx = Math.floor((rawCh - 60) / 2);
                logicCh = rawCh;
            } else if (typeof rawCh === 'number') {
                sIdx = rawCh;
                logicCh = 60 + (sIdx * 2);
            }
            if (window.PatchRegistry) {
                if (typeof window.PatchRegistry.getStereoInInput === 'function') {
                    return window.PatchRegistry.getStereoInInput(sIdx);
                }
                if (typeof window.PatchRegistry.getPairedChannelInput === 'function') {
                    return window.PatchRegistry.getPairedChannelInput(logicCh, logicCh + 1);
                }
            }
            return 'ST IN ' + (sIdx + 1);
        }

        // 3. MIX 1 a 8 (36 a 43, m0 a m7)
        if (type === 'mix' || type === 'output' || type === 'output_paired' || (typeof rawCh === 'number' && rawCh >= 36 && rawCh <= 43) || (typeof rawCh === 'string' && rawCh.startsWith('m'))) {
            let mIdx = 0;
            if (typeof rawCh === 'string' && rawCh.startsWith('m')) {
                mIdx = parseInt(rawCh.substring(1), 10) || 0;
            } else if (typeof rawCh === 'number' && rawCh >= 36 && rawCh <= 43) {
                mIdx = rawCh - 36;
            } else if (typeof rawCh === 'number') {
                mIdx = rawCh;
            }
            if (window.PatchRegistry && typeof window.PatchRegistry.getMixOutput === 'function') {
                const s = (window.mixesState && window.mixesState[mIdx]);
                if (s && s.paired && mIdx % 2 === 0) {
                    const out1 = window.PatchRegistry.getMixOutput(mIdx);
                    const out2 = window.PatchRegistry.getMixOutput(mIdx + 1);
                    return (out1 === out2) ? out1 : (out1 + ' | ' + out2);
                }
                return window.PatchRegistry.getMixOutput(mIdx);
            }
            return 'OMNI ' + (mIdx + 1);
        }

        // 4. BUS 1 a 8 (44 a 51, b0 a b7)
        if (type === 'bus' || type === 'bus_paired' || (typeof rawCh === 'number' && rawCh >= 44 && rawCh <= 51) || (typeof rawCh === 'string' && rawCh.startsWith('b'))) {
            let bIdx = 0;
            if (typeof rawCh === 'string' && rawCh.startsWith('b')) {
                bIdx = parseInt(rawCh.substring(1), 10) || 0;
            } else if (typeof rawCh === 'number' && rawCh >= 44 && rawCh <= 51) {
                bIdx = rawCh - 44;
            } else if (typeof rawCh === 'number') {
                bIdx = rawCh;
            }
            if (window.PatchRegistry && typeof window.PatchRegistry.getBusOutput === 'function') {
                const s = (window.busesState && window.busesState[bIdx]);
                if (s && s.paired && bIdx % 2 === 0) {
                    const out1 = window.PatchRegistry.getBusOutput(bIdx);
                    const out2 = window.PatchRegistry.getBusOutput(bIdx + 1);
                    return (out1 === out2) ? out1 : (out1 + ' | ' + out2);
                }
                return window.PatchRegistry.getBusOutput(bIdx);
            }
            return 'BUS ' + (bIdx + 1);
        }

        // 5. ENTRADAS 1 a 32 (0 a 31)
        const chNum = (typeof rawCh === 'number') ? rawCh : parseInt(rawCh, 10);
        if (!isNaN(chNum)) {
            if (window.PatchRegistry) {
                if (isPaired) {
                    const s = (typeof getChannelStateById === 'function') ? getChannelStateById(chNum) : (window.channelStates && window.channelStates[chNum]);
                    const partner = partnerId !== null && partnerId !== undefined ? partnerId : ((s && s.pairedWith !== null && s.pairedWith !== undefined) ? s.pairedWith : (chNum + 1));
                    return window.PatchRegistry.getPairedChannelInput(chNum, partner);
                }
                return window.PatchRegistry.getChannelInput(chNum);
            }
            const cs = window.channelStates || (typeof channelStates !== 'undefined' ? channelStates : null);
            if (cs && cs[chNum] && cs[chNum].patch !== undefined) {
                return (typeof decodeInputPatch === 'function') ? decodeInputPatch(cs[chNum].patch) : 'ID ' + cs[chNum].patch;
            }
        }

        return '--';
    }

}

// Expõe globalmente
window.ChannelStrip = ChannelStrip;

/* =========================================================================================
 * PONTES LEGADAS DE COMPATIBILIDADE (Preservadas para zero quebra no sistema principal)
 * ========================================================================================= */

function getFaderScaleHTML(isMaster) {
    const marks = isMaster ? [
        { d: 0, l: '0' },
        { d: -2.5, l: '' },
        { d: -5, l: '5' },
        { d: -7.5, l: '' },
        { d: -10, l: '10' },
        { d: -12.5, l: '' },
        { d: -15, l: '15' },
        { d: -17.5, l: '' },
        { d: -20, l: '20' },
        { d: -25, l: '25' },
        { d: -30, l: '30' },
        { d: -40, l: '40' },
        { d: -50, l: '50' },
        { d: -60, l: '60' },
        { d: -138, l: '-∞' }
    ] : [
        { d: 10, l: '+10' },
        { d: 7.5, l: '' },
        { d: 5, l: '5' },
        { d: 2.5, l: '' },
        { d: 0, l: '0' },
        { d: -2.5, l: '' },
        { d: -5, l: '5' },
        { d: -7.5, l: '' },
        { d: -10, l: '10' },
        { d: -12.5, l: '' },
        { d: -15, l: '15' },
        { d: -17.5, l: '' },
        { d: -20, l: '20' },
        { d: -25, l: '' },
        { d: -30, l: '30' },
        { d: -40, l: '40' },
        { d: -50, l: '50' },
        { d: -60, l: '' },
        { d: -138, l: '-∞' }
    ];

    if (musicianMode) return '';
    let html = '<div class="desk-db-scale">';
    marks.forEach(m => {
        let r;
        if (m.l === '-∞') r = 0;
        else r = dbToRaw(isMaster ? m.d + 10 : m.d);
        const p = (r / 1023) * 100;
        html += `<div class="desk-db-item" style="bottom: ${p}%">${m.l ? `<span>${m.l}</span>` : ''}<div class="tick ${m.l ? '' : 'tick-small'}"></div></div>`;
    });
    html += '</div>';
    return html;
}


function updateUI(ch, val, onState, soloState) {

    const isMaster = ch === 'master';
    let stateRef;
    let uiId = ch;

    if (isMaster) {
        stateRef = masterState;
    } else if (typeof ch === 'string' && ch.startsWith('m')) {
        stateRef = mixesState[ch.substring(1)];
    } else if (typeof ch === 'string' && ch.startsWith('b')) {
        stateRef = busesState[ch.substring(1)];
    } else if (typeof ch === 'number' && ch >= 36 && ch <= 43) {
        stateRef = mixesState[ch - 36];
        uiId = `m${ch - 36}`;
    } else if (typeof ch === 'number' && ch >= 44 && ch <= 51) {
        stateRef = busesState[ch - 44];
        uiId = `b${ch - 44}`;
    } else if (typeof ch === 'number' && ch >= 60 && ch <= 67) {
        stateRef = channelStates[32 + (ch - 60)];
        const stIndex = Math.floor((ch - 60) / 2);
        uiId = `st${stIndex}`;
    } else if (ch === 52) {
        stateRef = masterState;
        uiId = 'master';
    } else {
        stateRef = channelStates[ch];
    }

    if (!stateRef) return;

    // Guard anti-echo: bloqueia atualização de fader durante nudge para impedir
    // que o echo do mixer sobrescreva o valor recém-calculado pelo _applyNudgeStep
    const blockFaderUpdate = val !== undefined && val !== null && typeof window !== 'undefined' && window._nudgeBlockUntil && Date.now() < window._nudgeBlockUntil;

    if (typeof MainView !== 'undefined' && MainView.isActive && MainView.isActive()) {
        MainView.updateChannel(uiId, blockFaderUpdate ? undefined : val, onState, soloState);
    }
    if (typeof OutsView !== 'undefined' && OutsView.isActive && OutsView.isActive()) {
        OutsView.updateChannel(uiId, blockFaderUpdate ? undefined : val, onState, soloState);
    }
    if (typeof ChannelSetupCore !== 'undefined' && typeof ChannelSetupCore.updateChannel === 'function') {
        ChannelSetupCore.updateChannel(ch, blockFaderUpdate ? undefined : val, onState, soloState);
    }

    if (val !== undefined && val !== null && !blockFaderUpdate) {
        const elF = document.getElementById(`f${uiId}`);
        if (elF) elF.value = val;
        const elFMini = document.getElementById(`mini-f${uiId}`);
        if (elFMini) elFMini.value = val;

        const elV = document.getElementById(`v${uiId}`);
        if (elV) elV.innerText = rawToDb(val, layoutMode !== 'desktop', isMaster);
        const elVMini = document.getElementById(`mini-v${uiId}`);
        if (elVMini) elVMini.innerText = rawToDb(val, false, isMaster);

        // Se no modo músico ou modo técnico editando mix, salvamos no AUX correspondente
        if ((musicianMode || technicianMixMode) && typeof ch === 'number') {
            stateRef[`aux${activeMix}`] = val;
        } else {
            stateRef.value = val;
        }
    }
    if (onState !== undefined && onState !== null) {
        if ((musicianMode || technicianMixMode) && typeof ch === 'number') {
            stateRef[`aux${activeMix}On`] = onState;
        } else {
            stateRef.on = onState;
        }
        const elOn = document.getElementById(`on${uiId}`);
        if (elOn) elOn.classList.toggle('on-active', onState);
        const elOnMini = document.getElementById(`mini-on${uiId}`);
        if (elOnMini) elOnMini.classList.toggle('on-active', onState);

        // Novo: Subtle yellow background for desktop layout when channel is ON
        const elCard = document.getElementById(`card${uiId}`);
        if (elCard && layoutMode === 'desktop') elCard.classList.toggle('desk-on-bg', onState);
        const elCardMini = document.getElementById(`strip_mini_${uiId}`);
        if (elCardMini) elCardMini.classList.toggle('desk-on-bg', onState);

        // Novo: Colorized Label background
        const elLabel = document.getElementById(`label${uiId}`);
        if (elLabel && layoutMode === 'desktop') elLabel.classList.toggle('label-on', onState);
        const elLabelMini = document.getElementById(`mini-label${uiId}`);
        if (elLabelMini) elLabelMini.classList.toggle('label-on', onState);
    }
    if (soloState !== undefined && soloState !== null) {
        if (stateRef) stateRef.solo = soloState;
        const elSolo = document.getElementById(`solo${uiId}`);
        if (elSolo) elSolo.classList.toggle('solo-active', soloState);
        const elSoloMini = document.getElementById(`mini-solo${uiId}`);
        if (elSoloMini) elSoloMini.classList.toggle('solo-active', soloState);
        // Atualiza o indicador de SOLO no master sempre que qualquer solo muda
        if (typeof checkMasterSoloIndicator === 'function') {
            checkMasterSoloIndicator();
        }
    }
}
/**
 * 🚨 [CRITICAL SYNC LOGIC]
 * Esta função é o componente universal para faders desktop.
 * ATENÇÃO: As propriedades 'ids' e 'evtCh' são vitais para a sincronização com o servidor.
 * Não altere a lógica de IDs ('f${id}', 'v${id}', etc) sem garantir que o motor de 
 * sincronização em 'socket.js' e 'updateUI' seja atualizado de acordo.
 */
function createDesktopStrip(config) {
    const {
        id,              // ID base
        elId,            // ID do container card
        title,           // Texto no topo/base
        name,            // Texto display verde
        customClass = "",
        onAction,
        configAction = "",
        isMaster = false,
        hasSolo = false,
        evtCh,           // Identificador do socket (0, 'm0', etc)
        onWheelAction = "handleWheelFader",
        onInputAction = "faderInput",
        onNudgeStartAction = "startNudge",
        onNudgeStopAction = "stopNudge",
        type = "main",
        ids = {},        // Overrides de IDs (ex: { f: 'aux_f_1' })
        val = 0,         // Valor inicial do fader
        dbLabel = "-∞",  // Texto inicial do dB
        isOn = false,    // Estado ON/OFF inicial
        solo = false,    // Estado SOLO inicial
        isPaired = false,
        partnerId = null,
        hasPan = true,    // Define se exibe o indicador de Pan
        dataCh = ""      // Canal real para meters
    } = config;

    const pfx = config.idPrefix || "";
    // Resolve IDs: Se não houver override, usa padrao (f0, v0, etc)
    const fId = ids.f || `${pfx}f${id}`;
    const vId = ids.v || `${pfx}v${id}`;
    const onId = ids.on || `${pfx}on${id}`;
    const soloId = ids.solo || `${pfx}solo${id}`;
    const pId = ids.p || `${pfx}p${id}`;
    const mId = ids.m || `${pfx}m${id}`;
    const nameId = ids.name || `${pfx}name${id}`;
    const labelId = ids.label || `${pfx}label${id}`;
    const patchId = ids.patch || `${pfx}patch-zone-${id}`;
    const patchValId = ids.patchVal || `${pfx}patch-val-${id}`;
    const patchText = config.patchText || '';

    const wheelCall = `${onWheelAction}(event, ${evtCh})`;
    const inputCall = `${onInputAction}(event, ${evtCh})`;

    return `
        <div class="fader-card-desktop ${customClass}" id="${ids.card || `${pfx}card${id}`}" ${dataCh !== undefined && dataCh !== '' ? `data-ch="${dataCh}"` : ''} ${partnerId !== null ? `data-partner-ch="${partnerId}"` : ''}>
            <div class="desk-label-wrapper">
                <div class="desk-label" id="${labelId}" style="cursor: pointer;" onclick="${configAction}">${title}</div>
                ${dataCh !== undefined && dataCh !== '' ? `<div class="desk-label-lock" data-ch="${dataCh}">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                        <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
                        <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
                    </svg>
                </div>` : ''}
            </div>

            ${hasSolo ?
            `<button id="${soloId}" class="btn-cue ${solo ? 'solo-active' : ''}" onclick="${pfx === 'mini-' ? `soloReplace('kSetupSoloChOn/kSoloChOn', ${evtCh})` : `toggleState('kSetupSoloChOn/kSoloChOn', ${evtCh})`}">SOLO</button>` :
            isMaster ?
                `<button id="master-solo-btn" class="btn-cue" disabled onclick="clearAllSolos()">SOLO</button>` :
                config.topExtraHtml !== undefined ?
                    config.topExtraHtml :
                    `<div class="btn-cue-placeholder"></div>`}    
            <div class="desk-ch-name-zone" onclick="${pfx && pfx === 'mini-' && config.type === 'main' ? 'openNameEditor()' : configAction}">
                <div id="${nameId}" class="desk-ch-name">${name}</div>
            </div>

            ${isMaster ? `
            <div class="master-meter-section" onclick="openMeterConfigModal('master')">
                <div class="master-meter-divider">MEDIDORES</div>
                <div class="master-meter-group">
                    <span class="master-meter-label">MASTER:</span>
                    <span id="master-meter-indicator-btn" class="master-meter-badge">${window.currentMeterPosMasterLabel || 'PRE'}</span>
                </div>
                <div class="master-meter-group">
                    <span class="master-meter-label">CANAIS:</span>
                    <span id="channels-meter-indicator-btn" class="master-meter-badge">${window.currentMeterPosChannelsLabel || 'PRE'}</span>
                </div>
            </div>
            ` : ''}

            ${config.auxSectionHtml || ''}

            <button id="${onId}" class="btn-on-desk ${isOn ? 'on-active' : ''}" onclick="${onAction}">ON</button>

            <div class="nudge-zone-desk" onpointerdown="${onNudgeStartAction}(${evtCh}, 1)" onpointerup="${onNudgeStopAction}()" onpointerleave="${onNudgeStopAction}()" onpointercancel="${onNudgeStopAction}()" onclick="event.stopPropagation()">
                <button class="btn-nudge-desk">+</button>
            </div>

            <div class="desk-db-val">
                <span id="${vId}">${dbLabel}</span>
            </div>

            <div class="desk-fader-container" onwheel="${wheelCall}">
                ${getFaderScaleHTML(isMaster)}
                <input type="range" id="${fId}" min="0" max="1023" value="${val}" orient="vertical" oninput="${inputCall}">
                ${(type === 'main' || type === 'output') ? `
                <div class="desk-meter-container" style="display: flex; flex-direction: column; align-items: center; margin-left: 2px; height: 100%;">
                    <div id="${pId}" class="desk-peak-led"></div>
                    <div style="display: flex; gap: 2px; flex: 1; width: 100%; justify-content: center;">
                        <div class="desk-meter-wrap" style="margin-top: 5px; flex: 0 0 4px; height: 92%;">
                            <div class="desk-meter-curtain" id="${mId}"></div>
                        </div>
                        ${isPaired ? `
                        <div class="desk-meter-wrap" style="margin-top: 5px; flex: 0 0 4px; height: 92%;">
                            <div class="desk-meter-curtain" id="m${partnerId}"></div>
                        </div>
                        ` : ''}
                    </div>
                </div>` : ''}
            </div>

            <div class="nudge-zone-desk" onpointerdown="${onNudgeStartAction}(${evtCh}, -1)" onpointerup="${onNudgeStopAction}()" onpointerleave="${onNudgeStopAction}()" onpointercancel="${onNudgeStopAction}()" onclick="event.stopPropagation()">
                <button class="btn-nudge-desk">-</button>
            </div>
            
            <div class="desk-pan-indicator" id="pani${ids.card || `${pfx}card${id}`}"
                 ${layoutMode === 'desktop' && hasPan ? `
                    onwheel="handleWheelPan(event, ${evtCh}, ${isMaster ? 'null' : partnerId})" 
                    ondblclick="resetPan(event, ${evtCh}, ${isMaster ? 'null' : partnerId})"
                    onpointerdown="startPanLongPress(event, ${evtCh}, ${isMaster ? 'null' : partnerId})"
                    onpointermove="handlePanPointerMove(event)"
                    onpointerup="stopPanLongPress(event)"
                    onpointercancel="stopPanLongPress(event)"` : ''}>
                ${hasPan ? `
                <span class="desk-pan-l">L</span>
                <div class="desk-pan-tracks-container">
                    ${(() => {
                const getPanTrackHTML = (ch) => {
                    let panVal = 0;
                    const stateRef = typeof getChannelStateById === 'function' ? getChannelStateById(ch) : null;
                    if (stateRef && stateRef.pan !== undefined) {
                        panVal = stateRef.pan;
                    }

                    const percent = ((panVal + 63) / 126) * 100;
                    let panClass = "pan-center";
                    if (panVal < 0) panClass = "pan-left";
                    if (panVal > 0) panClass = "pan-right";

                    return `
                                <div class="desk-pan-track" data-pan-ch="${ch}">
                                    <div class="desk-pan-center-tick"></div>
                                    <div class="desk-pan-thumb ${panClass}" style="left:${percent}%"></div>
                                </div>
                            `;
                };

                let tracksHTML = getPanTrackHTML(evtCh);
                if (isPaired && partnerId !== null && !isMaster) {
                    tracksHTML += getPanTrackHTML(partnerId);
                }
                return tracksHTML;
            })()}
                </div>
                <span class="desk-pan-r">R</span>` : ''}
            </div>

            ${!isMaster ? `
            <div class="desk-patch-zone" id="${patchId}" onclick="${configAction}">
                <span class="desk-patch-name" id="${patchValId}">${patchText || '--'}</span>
            </div>
            ` : ''}
        </div>
    `;
}

/**
 * Atualiza o indicador visual de Pan no fader desktop.
 * @param {number|string} channel  ID global do canal (0-31, 60-67, ou 'master')
 * @param {number}        panValue Valor entre -63 (L) e +63 (R)
 */
function updatePanIndicator(channel, panValue) {
    if (typeof MainView !== 'undefined' && MainView.isActive && MainView.isActive()) {
        MainView.updatePan(channel, panValue);
    }
    if (typeof OutsView !== 'undefined' && OutsView.isActive && OutsView.isActive()) {
        OutsView.updatePan(channel, panValue);
    }
    if (typeof ChannelSetupCore !== 'undefined' && typeof ChannelSetupCore.updatePan === 'function') {
        ChannelSetupCore.updatePan(channel, panValue);
    }

    // pan -63 → 0%, pan 0 → 50%, pan +63 → 100%
    const pct = ((panValue + 63) / 126) * 100;

    const isMaster = (channel === 52 || channel === 'master' || channel === "'master'");
    const targetCh = isMaster ? 'master' : channel;
    const selector = `.desk-pan-track[data-pan-ch="${targetCh}"], .desk-pan-track[data-pan-ch="'${targetCh}'"], .desk-pan-track[data-pan-ch="${channel}"]`;

    // Busca todas as trilhas na UI (desktop card ou mobile routing etc)
    const tracks = document.querySelectorAll(selector);

    tracks.forEach(track => {
        const thumb = track.querySelector('.desk-pan-thumb');
        if (!thumb) return;

        thumb.style.left = `${pct}%`;

        // Cor: centro = cinza, qualquer lado = roxo
        if (panValue === 0) {
            thumb.classList.add('pan-center');
        } else {
            thumb.classList.remove('pan-center');
        }
    });
}

/**
 * Atualiza dinamicamente os badges de patch no layout desktop e mobile.
 */
function updateDesktopPatchBadges() {
    if (!window.PatchRegistry) return;

    // Notifica o mini-fader aberto em ChannelSetupCore (se houver)
    if (typeof ChannelSetupCore !== 'undefined' && typeof ChannelSetupCore.updatePatch === 'function') {
        ChannelSetupCore.updatePatch();
    }

    // Se estiver usando o novo gerenciador MainView / OutsView
    if (typeof MainView !== 'undefined' && MainView.isActive && MainView.isActive()) {
        for (let i = 0; i < 32; i++) {
            const s = (typeof getChannelStateById === 'function') ? getChannelStateById(i) : (window.channelStates && window.channelStates[i]);
            const txt = (s && s.paired && s.pairedWith !== null)
                ? window.PatchRegistry.getPairedChannelInput(i, s.pairedWith)
                : window.PatchRegistry.getChannelInput(i);
            MainView.updatePatch(i, txt);
        }
    }

    if (layoutMode !== 'desktop') return;

    function applyTextAndMarquee(el, txt) {
        if (!el) return;
        const val = txt || '--';
        el.innerText = val;
        el.title = val;

        // Se o texto for maior que o container, ativa marquee lento e suave
        requestAnimationFrame(() => {
            const parent = el.parentElement;
            if (!parent) return;
            const diff = el.scrollWidth - parent.clientWidth;
            if (diff > 2) {
                el.style.setProperty('--marquee-dist', `-${diff + 8}px`);
                el.classList.add('desk-patch-marquee');
            } else {
                el.classList.remove('desk-patch-marquee');
                el.style.removeProperty('--marquee-dist');
            }
        });
    }

    // Canais 0-31
    for (let i = 0; i < 32; i++) {
        const el = document.getElementById(`patch-val-${i}`);
        if (el) {
            const s = (typeof getChannelStateById === 'function') ? getChannelStateById(i) : (window.channelStates && window.channelStates[i]);
            const txt = (s && s.paired && s.pairedWith !== null)
                ? window.PatchRegistry.getPairedChannelInput(i, s.pairedWith)
                : window.PatchRegistry.getChannelInput(i);
            applyTextAndMarquee(el, txt);
        }
    }

    // ST IN 0-3 (st0..st3)
    for (let i = 0; i < 4; i++) {
        const el = document.getElementById(`patch-val-st${i}`);
        if (el) {
            const ch = 32 + (i * 2);
            applyTextAndMarquee(el, window.PatchRegistry.getPairedChannelInput(ch, ch + 1));
        }
    }

    // MIX 0-7 (m0..m7) & BUS 0-7 (b0..b7)
    for (let i = 0; i < 8; i++) {
        const elMix = document.getElementById(`patch-val-m${i}`);
        if (elMix) {
            const s = (window.mixesState && window.mixesState[i]);
            let txt = window.PatchRegistry.getMixOutput(i);
            if (s && s.paired && i % 2 === 0) {
                const out1 = window.PatchRegistry.getMixOutput(i);
                const out2 = window.PatchRegistry.getMixOutput(i + 1);
                txt = (out1 === out2) ? out1 : `${out1} | ${out2}`;
            }
            applyTextAndMarquee(elMix, txt);
        }
        const elBus = document.getElementById(`patch-val-b${i}`);
        if (elBus) {
            const s = (window.busesState && window.busesState[i]);
            let txt = window.PatchRegistry.getBusOutput(i);
            if (s && s.paired && i % 2 === 0) {
                const out1 = window.PatchRegistry.getBusOutput(i);
                const out2 = window.PatchRegistry.getBusOutput(i + 1);
                txt = (out1 === out2) ? out1 : `${out1} | ${out2}`;
            }
            applyTextAndMarquee(elBus, txt);
        }
    }
}
window.updateDesktopPatchBadges = updateDesktopPatchBadges;

function createDesktopChannelStrip(i, isMaster = false, idPrefix = "") {
    const s = isMaster ? masterState : channelStates[i];
    let title = isMaster ? "MASTER" : `${i + 1}`;

    // Se estiver pareado, o título mostra os dois canais (ex: 1 + 2)
    if (!isMaster && s.paired) {
        title = `${i + 1} + ${i + 2}`;
    }

    let nameDiv = isMaster ? (s.name !== undefined ? s.name : "MASTER") : (s.name !== undefined ? s.name : "...");
    const globalId = isMaster ? 52 : i;
    if (window.resolvedNames && window.resolvedNames[globalId] && typeof window.resolvedNames[globalId].name === 'string') {
        nameDiv = window.resolvedNames[globalId].name;
    }
    let customClass = isMaster ? "master-card-desktop" : "";
    if (!isMaster) {
        if (i < 16) customClass += " fader-group-1";
        else if (i < 32) customClass += " fader-group-2";

        // Aplica classe de largura dupla se estiver pareado
        if (s.paired) customClass += " fader-card-paired";
    }

    let val = s.value;
    let isOn = s.on;
    let solo = !isMaster ? s.solo : false;

    // Se estivermos editando um Mix (Sends on Faders)
    if ((musicianMode || technicianMixMode) && !isMaster) {
        val = s[`aux${activeMix}`] || 0;
        isOn = s[`aux${activeMix}On`] || false;
    }

    let onAction = isMaster ? "confirmMasterOn()" : `toggleState('kInputChannelOn/kChannelOn', ${i})`;
    if ((musicianMode || technicianMixMode) && !isMaster) {
        onAction = `toggleState('kInputAUX/kAUX${activeMix}On', ${i})`;
    }

    let patchText = '--';
    if (!isMaster && window.PatchRegistry) {
        patchText = s.paired && s.pairedWith !== null
            ? window.PatchRegistry.getPairedChannelInput(i, s.pairedWith)
            : window.PatchRegistry.getChannelInput(i);
    }

    return createDesktopStrip({
        id: isMaster ? 'master' : i,
        evtCh: isMaster ? "'master'" : i,
        title,
        name: nameDiv,
        customClass,
        isMaster,
        idPrefix,
        hasSolo: !isMaster && !musicianMode && !technicianMixMode,
        onAction,
        val,
        isOn,
        solo,
        dbLabel: rawToDb(val, false, isMaster),
        configAction: musicianMode ? "" : (idPrefix ? "" : `openChannelConfig(event, ${isMaster ? 52 : i})`), // Evita recursão no mini-fader
        type: "main",
        isPaired: isMaster || (!isMaster && s.paired),
        partnerId: !isMaster && s.paired ? s.pairedWith : (isMaster ? 'master-r' : null),
        dataCh: isMaster ? "master" : i,
        patchText
    });
}

/**
 * 🚨 [CRITICAL SYNC LOGIC]
 * Componente universal para faders MOBILE.
 */
function createMobileStrip(config) {
    const {
        id,
        title,
        name,
        customClass = "",
        onAction,
        configAction = "",
        isMaster = false,
        hasSolo = false,
        evtCh,
        onInputAction = "faderInput",
        onNudgeStartAction = "startNudge",
        onNudgeStopAction = "stopNudge",
        ids = {},
        val = 0,
        dbLabel = "-∞",
        isOn = false,
        dataCh = "",
        onTop = false,   // Se true, renderiza o botão ON antes do título/fader
        isPaired = false,
        partnerId = null
    } = config;

    const pfx = config.idPrefix || "";
    const fId = ids.f || `${pfx}f${id}`;
    const vId = ids.v || `${pfx}v${id}`;
    const onId = ids.on || `${pfx}on${id}`;
    const soloId = ids.solo || `${pfx}solo${id}`;
    const nameId = ids.name || `${pfx}name${id}`;
    const cardId = ids.card || `${pfx}card${id}`;

    const inputCall = `${onInputAction}(event, ${evtCh})`;
    const onBtn = `<button id="${onId}" class="btn-state ${isOn ? 'on-active' : ''}" onclick="${onAction}">On</button>`;

    return `
        <div class="fader-card ${customClass}" id="${cardId}" ${dataCh !== undefined && dataCh !== '' ? `data-ch="${dataCh}"` : ''} ${partnerId !== null ? `data-partner-ch="${partnerId}"` : ''}>
            ${isPaired ? `
            <div class="mobile-meter-curtain-container">
                <div class="mobile-meter-curtain vu-l"></div>
                <div class="mobile-meter-curtain vu-r"></div>
            </div>
            ` : `
            <div class="mobile-meter-curtain-container">
                <div class="mobile-meter-curtain vu-l"></div>
            </div>
            `}
            ${getMobileScaleHTML()}
            ${onTop ? onBtn : ''}
            <div class="ch-clickable-zone top" onclick="${pfx && pfx === 'mini-' && config.type === 'main' ? 'openNameEditor()' : configAction}">
                <h2 class="card-title">${title}</h2>
                <div id="${nameId}" class="ch-name">${name}</div>
            </div>
            
            ${!onTop ? onBtn : ''}
            ${hasSolo ? `<button id="${soloId}" class="btn-state" onclick="${pfx === 'mini-' ? `soloReplace('kSetupSoloChOn/kSoloChOn', ${evtCh})` : `toggleState('kSetupSoloChOn/kSoloChOn', ${evtCh})`}">Solo</button>` : isMaster ? `<button id="master-solo-btn" class="btn-state" disabled onclick="clearAllSolos()">SOLO</button>` : config.topExtraHtml !== undefined ? config.topExtraHtml : ''}
            ${isMaster ? `
            <button class="btn-state mobile-master-medidores-btn" onclick="openMeterConfigModal('master')">MEDIDORES</button>
            ` : ''}

            <div class="nudge-zone" onpointerdown="${onNudgeStartAction}(${evtCh}, 1)" onpointerup="${onNudgeStopAction}()" onpointerleave="${onNudgeStopAction}()" onpointercancel="${onNudgeStopAction}()" oncontextmenu="return false;" onclick="event.stopPropagation()">
                <button class="btn-nudge pointer-none">+</button>
            </div>
            
            <div class="fader-rotated-container" onwheel="handleWheelFader(event, ${typeof actionCh !== 'undefined' ? actionCh : evtCh})">
                <input type="range" id="${fId}" min="0" max="1023" value="${val}" orient="vertical" oninput="${inputCall}" onclick="event.stopPropagation()">
            </div>
            
            <div class="ch-clickable-zone bottom mt-auto" onclick="${configAction}">
                <div class="nudge-zone" onpointerdown="${onNudgeStartAction}(${evtCh}, -1)" onpointerup="${onNudgeStopAction}()" onpointerleave="${onNudgeStopAction}()" onpointercancel="${onNudgeStopAction}()" oncontextmenu="return false;" onclick="event.stopPropagation()">
                    <button class="btn-nudge pointer-none">-</button>
                    <h1 id="${vId}" class="fader-val">${dbLabel}</h1>
                </div>
            </div>
        </div>
    `;
}

function createChannelStrip(i, isMaster = false, idPrefix = "") {
    if (layoutMode === 'desktop') {
        return createDesktopChannelStrip(i, isMaster, idPrefix);
    }

    const s = isMaster ? masterState : channelStates[i];
    let title = isMaster ? "STEREO" : `CH ${i + 1}`;

    // Mobile title para pareado
    if (!isMaster && s.paired) {
        title = `CH ${i + 1} + ${i + 2}`;
    }

    let nameDiv = isMaster ? "MASTER" : title;
    const globalId = isMaster ? 52 : i;
    if (window.resolvedNames && window.resolvedNames[globalId] && typeof window.resolvedNames[globalId].name === 'string') {
        nameDiv = window.resolvedNames[globalId].name;
    }
    let customClass = isMaster ? "master-card" : "";
    if (!isMaster) {
        if (i < 16) customClass = "fader-group-1";
        else if (i < 32) customClass = "fader-group-2";

        // Aplica largura dupla no mobile
        if (s.paired) customClass += " fader-card-paired";
    }

    let val = s.value;
    let isOn = s.on;

    if ((musicianMode || technicianMixMode) && !isMaster) {
        val = s[`aux${activeMix}`] || 0;
        isOn = s[`aux${activeMix}On`] || false;
    }

    let onAction = isMaster ? "confirmMasterOn()" : `toggleState('kInputChannelOn/kChannelOn', ${i})`;
    if ((musicianMode || technicianMixMode) && !isMaster) {
        onAction = `toggleState('kInputAUX/kAUX${activeMix}On', ${i})`;
    }

    return createMobileStrip({
        id: isMaster ? 'master' : i,
        evtCh: isMaster ? "'master'" : i,
        title,
        name: nameDiv,
        customClass,
        isMaster,
        idPrefix,
        hasSolo: !isMaster && !musicianMode && !technicianMixMode,
        onAction,
        val,
        isOn,
        dbLabel: rawToDb(val, true, isMaster),
        configAction: musicianMode ? "" : (idPrefix ? "" : `openChannelConfig(event, ${isMaster ? 52 : i})`),
        type: "main",
        dataCh: isMaster ? "master" : i,
        onTop: musicianMode,  // Botão ON no topo apenas no modo músico
        isPaired: isMaster || (!isMaster && s.paired),
        partnerId: !isMaster && s.paired ? s.pairedWith : (isMaster ? 'master-r' : null)
    });
}

function createDesktopOutputStrip(i, type, idPrefix = "") {
    let prefix, title, cmdPrefix, customClass, configId, ch, stateRef;

    if (type === 'mix') {
        prefix = 'm';
        title = `MIX ${i + 1}`;
        cmdPrefix = 'kAUX';
        customClass = "fader-group-mix";
        configId = 36 + i;
        ch = `'m${i}'`;
        stateRef = mixesState[i];
    } else if (type === 'bus') {
        prefix = 'b';
        title = `BUS ${i + 1}`;
        cmdPrefix = 'kBus';
        customClass = "fader-group-bus";
        configId = 44 + i;
        ch = `'b${i}'`;
        stateRef = busesState[i];
    } else if (type === 'stIn') {
        prefix = 'st';
        title = `ST IN ${i + 1}`;
        cmdPrefix = 'kInput';
        customClass = "fader-group-st";
        configId = 60 + (i * 2);
        ch = 32 + (i * 2);
        stateRef = channelStates[ch];
    }

    let nameDiv = title;
    if (window.resolvedNames && window.resolvedNames[configId] && typeof window.resolvedNames[configId].name === 'string') {
        nameDiv = window.resolvedNames[configId].name;
    }
    if (stateRef && stateRef.paired && i % 2 === 0 && (type === 'mix' || type === 'bus')) {
        const label = type === 'mix' ? 'MIX' : 'BUS';
        title = `${label} ${i + 1} + ${i + 2}`;
    }
    const actionCh = type === 'stIn' ? configId : ch;

    let patchText = '--';
    if (window.PatchRegistry) {
        if (type === 'stIn') {
            patchText = window.PatchRegistry.getPairedChannelInput(ch, ch + 1);
        } else if (type === 'mix') {
            if (stateRef && stateRef.paired && i % 2 === 0) {
                const out1 = window.PatchRegistry.getMixOutput(i);
                const out2 = window.PatchRegistry.getMixOutput(i + 1);
                patchText = (out1 === out2) ? out1 : `${out1} | ${out2}`;
            } else {
                patchText = window.PatchRegistry.getMixOutput(i);
            }
        } else if (type === 'bus') {
            if (stateRef && stateRef.paired && i % 2 === 0) {
                const out1 = window.PatchRegistry.getBusOutput(i);
                const out2 = window.PatchRegistry.getBusOutput(i + 1);
                patchText = (out1 === out2) ? out1 : `${out1} | ${out2}`;
            } else {
                patchText = window.PatchRegistry.getBusOutput(i);
            }
        }
    }

    return createDesktopStrip({
        id: prefix + i,
        evtCh: actionCh,
        title,
        name: nameDiv,
        customClass,
        idPrefix,
        onAction: `toggleState('${cmdPrefix}ChannelOn/kChannelOn', ${actionCh})`,
        configAction: `openChannelConfig(event, ${configId})`,
        type: "output",
        hasSolo: true,
        solo: stateRef.solo,
        isPaired: type === 'stIn',
        partnerId: type === 'stIn' ? configId + 1 : null,
        hasPan: type === 'stIn',
        dataCh: configId,
        patchText,
        auxSectionHtml: (type === 'mix' && idPrefix === 'mini-') ? `
            <div class="master-meter-section aux-position-section" onclick="openAuxConfigModal(${i})">
                <div class="master-meter-divider">POSIÇÃO</div>
                <div class="master-meter-group">
                    <span class="master-meter-label">GLOBAL:</span>
                    <span id="aux-global-badge-${i}" class="master-meter-badge">${window.getMixBusGlobalLabel ? window.getMixBusGlobalLabel(i) : 'PRE'}</span>
                </div>
                <div class="master-meter-group">
                    <span class="master-meter-label">PRE-P:</span>
                    <span id="aux-prepoint-badge-${i}" class="master-meter-badge">${window.getMixBusPrePointLabel ? window.getMixBusPrePointLabel(i) : 'POST ON'}</span>
                </div>
            </div>
        ` : ''
    });
}

function createOutputStrip(i, type, idPrefix = "") {
    if (layoutMode === 'desktop') return createDesktopOutputStrip(i, type, idPrefix);

    let prefix, title, cmdPrefix, customClass, configId, ch, stateRef;

    if (type === 'mix') {
        prefix = 'm';
        title = `MIX ${i + 1}`;
        cmdPrefix = 'kAUX';
        customClass = "fader-group-mix";
        configId = 36 + i;
        ch = `'m${i}'`;
        stateRef = mixesState[i];
    } else if (type === 'bus') {
        prefix = 'b';
        title = `BUS ${i + 1}`;
        cmdPrefix = 'kBus';
        customClass = "fader-group-bus";
        configId = 44 + i;
        ch = `'b${i}'`;
        stateRef = busesState[i];
    } else if (type === 'stIn') {
        prefix = 'st';
        title = `ST IN ${i + 1}`;
        cmdPrefix = 'kInput';
        customClass = "fader-group-st";
        configId = 60 + (i * 2);
        ch = 32 + (i * 2);
        stateRef = channelStates[ch];
    }

    let nameDiv = title;
    if (window.resolvedNames && window.resolvedNames[configId] && typeof window.resolvedNames[configId].name === 'string') {
        nameDiv = window.resolvedNames[configId].name;
    }
    if (stateRef && stateRef.paired && i % 2 === 0 && (type === 'mix' || type === 'bus')) {
        const label = type === 'mix' ? 'MIX' : 'BUS';
        title = `${label} ${i + 1} + ${i + 2}`;
    }
    const actionCh = type === 'stIn' ? configId : ch;

    const pfx = idPrefix || "";
    return `
        <div class="fader-card ${customClass}" id="${pfx}card${prefix}${i}" ${type === 'stIn' ? `data-ch="${configId}" data-partner-ch="${configId + 1}"` : `data-ch="${configId}"`}>
            ${type === 'stIn' ? `
            <div class="mobile-meter-curtain-container">
                <div class="mobile-meter-curtain vu-l"></div>
                <div class="mobile-meter-curtain vu-r"></div>
            </div>
            ` : `
            <div class="mobile-meter-curtain-container">
                <div class="mobile-meter-curtain vu-l"></div>
            </div>
            `}
            ${getMobileScaleHTML()}
            <div class="ch-clickable-zone top" onclick="${idPrefix ? "" : `openChannelConfig(event, ${configId})`}">
                <h2 class="card-title" style="color: ${type === 'mix' ? '#ffcc00' : type === 'bus' ? '#00ffcc' : '#ff00ff'}">${title}</h2>
                <div id="${pfx}name${prefix}${i}" class="ch-name">${nameDiv}</div>
            </div>
            
            <button id="${pfx}on${prefix}${i}" class="btn-state" onclick="toggleState('${cmdPrefix}ChannelOn/kChannelOn', ${actionCh})">On</button>
            <button id="${pfx}solo${prefix}${i}" class="btn-state" onclick="${pfx === 'mini-' ? `soloReplace('kSetupSoloChOn/kSoloChOn', ${actionCh})` : `toggleState('kSetupSoloChOn/kSoloChOn', ${actionCh})`}">Solo</button>
            ${type === 'mix' && idPrefix === 'mini-' ? `<button class="btn-state mobile-master-medidores-btn" onclick="openAuxConfigModal(${i})">POSIÇÃO</button>` : ''}

            <div class="nudge-zone" onpointerdown="startNudge(${actionCh}, 1)" onpointerup="stopNudge()" onpointerleave="stopNudge()" onpointercancel="stopNudge()" oncontextmenu="return false;" onclick="event.stopPropagation()">
                <button class="btn-nudge pointer-none">+</button>
            </div>
            
            <div class="fader-rotated-container" onwheel="handleWheelFader(event, ${typeof actionCh !== 'undefined' ? actionCh : evtCh})">
                <input type="range" id="${pfx}f${prefix}${i}" min="0" max="1023" value="0" orient="vertical" oninput="faderInput(event, ${actionCh})" onclick="event.stopPropagation()">
            </div>
            
            <div class="ch-clickable-zone bottom mt-auto" onclick="${type === 'mix' && !idPrefix ? `enterTechnicianMixMode(${i})` : ''}">
                <div class="nudge-zone" onpointerdown="startNudge(${actionCh}, -1)" onpointerup="stopNudge()" onpointerleave="stopNudge()" onpointercancel="stopNudge()" oncontextmenu="return false;" onclick="event.stopPropagation()">
                    <button class="btn-nudge pointer-none">-</button>
                    <h1 id="${pfx}v${prefix}${i}" class="fader-val">-∞</h1>
                </div>
            </div>
        </div>
    `;
}

function getMobileScaleHTML() {
    if (musicianMode) return '';
    const marks = [0, -10, -30];
    let html = '<div class="mobile-db-scale-overlay">';
    marks.forEach(db => {
        const raw = dbToRaw(db);
        const topPercent = 100 - ((raw / 1023) * 100);
        html += `<div class="mobile-db-tick" style="top: ${topPercent}%"><span>${db}</span></div>`;
    });
    html += '</div>';
    return html;
}

function isValidChannelForLayer(i) {
    if (!layerNavEnabled) return true;
    const isMain = !musicianMode && !outsMode && !technicianMixMode && activeConfigChannel === null;
    if (!isMain) return true;
    return i >= activeLayerStart && i < activeLayerStart + 16;
}

function initUI() {
    // Qualquer auto-repeat (+/-) ativo pertence a um DOM prestes a ser reconstruído:
    // interrompe antes de destruir para nenhum timer continuar emitindo MIDI.
    if (typeof window !== 'undefined' && window.NudgeGuard) {
        window.NudgeGuard.stopAll('initUI');
    }
    if (typeof resetFaderCache === 'function') resetFaderCache();
    let html = '';

    const sidebar = document.querySelector('.sidebar');
    if (!sidebar) return;
    if (musicianMode) {
        sidebar.classList.add('sidebar-musician');
        document.body.classList.add('musician-active');
    } else {
        sidebar.classList.remove('sidebar-musician');
        document.body.classList.remove('musician-active');
    }

    const isConfig = activeConfigChannel !== null;

    let dockMode;
    if (musicianMode) {
        dockMode = 'musician';
    } else if (isConfig) {
        dockMode = 'channelConfig';
    } else if (technicianMixMode) {
        dockMode = 'techMix';
    } else if (outsMode) {
        dockMode = 'outs';
    } else {
        dockMode = 'main';
    }

    if (typeof renderDock === 'function') renderDock(dockMode);
    if (typeof updateSidebarInfo === 'function') updateSidebarInfo();

    // DOCK & MACROS visibility in Musician Mode
    const macrosPanel = document.getElementById('sidebarMacros');
    if (macrosPanel) {
        macrosPanel.style.display = musicianMode ? 'none' : 'block';
    }

    const dockPanel = document.getElementById('sidebarDock');
    if (dockPanel) dockPanel.style.display = musicianMode ? 'none' : 'block';

    const musicianExitBtn = document.getElementById('musicianExitBtn');
    if (musicianExitBtn) musicianExitBtn.style.setProperty('display', musicianMode ? 'flex' : 'none', 'important');

    const musicianMetersBtn = document.getElementById('musicianMetersBtn');
    if (musicianMetersBtn) musicianMetersBtn.style.setProperty('display', musicianMode ? 'flex' : 'none', 'important');

    const volumeGeralBtn = document.getElementById('volumeGeralBtn');
    if (volumeGeralBtn) volumeGeralBtn.style.setProperty('display', musicianMode ? 'flex' : 'none', 'important');

    const musicianFsBtn = document.getElementById('musicianFsBtn');
    if (musicianFsBtn) {
        const isStandalone = window.navigator.standalone === true;
        if (musicianMode && !isStandalone) {
            musicianFsBtn.style.removeProperty('display');
        } else {
            musicianFsBtn.style.setProperty('display', 'none', 'important');
        }
    }

    const isMainScreen = (!outsMode && !musicianMode && !technicianMixMode && activeConfigChannel === null);

    if (isMainScreen && typeof MainView !== 'undefined' && typeof MainView.render === 'function') {
        MainView.render();
        // Rebuild meter cache synchronously after main strip render so wasmRenderLoop can see the DOM
        if (typeof window !== 'undefined' && typeof window.buildMeterCache === 'function') {
            window.buildMeterCache();
        }
        // Inicializa os indicadores de Pan
        for (let i = 0; i < NUM_CHANNELS; i++) {
            if (!isValidChannelForLayer(i)) continue;
            const s = channelStates[i];
            if (s && s.pan !== undefined) updatePanIndicator(i, s.pan);
        }
        checkMasterSoloIndicator();
        return;
    }

    if (typeof MainView !== 'undefined' && typeof MainView.deactivate === 'function') {
        MainView.deactivate();
    }

    const isOutsScreen = (outsMode && !musicianMode && !technicianMixMode && activeConfigChannel === null);

    if (isOutsScreen && typeof OutsView !== 'undefined' && typeof OutsView.render === 'function') {
        OutsView.render();
        // Rebuild meter cache synchronously after outs strip render so wasmRenderLoop can see the DOM
        if (typeof window !== 'undefined' && typeof window.buildMeterCache === 'function') {
            window.buildMeterCache();
        }
        checkMasterSoloIndicator();
        return;
    }

    if (typeof OutsView !== 'undefined' && typeof OutsView.deactivate === 'function') {
        OutsView.deactivate();
    }

    if (outsMode && !musicianMode && !technicianMixMode) {
        for (let i = 0; i < 8; i++) {
            if (mixesState[i] && mixesState[i].paired && i % 2 !== 0) continue;
            html += createOutputStrip(i, 'mix');
        }
        for (let i = 0; i < 8; i++) {
            if (busesState[i] && busesState[i].paired && i % 2 !== 0) continue;
            html += createOutputStrip(i, 'bus');
        }
        for (let i = 0; i < 4; i++) html += createOutputStrip(i, 'stIn');
    } else {
        for (let i = 0; i < NUM_CHANNELS; i++) {
            if (!isValidChannelForLayer(i)) continue;
            const state = channelStates[i];
            // Se estiver pareado, pulamos a renderização do canal PAR (o segundo do par)
            if (state && state.paired && i % 2 !== 0) {
                continue;
            }
            html += createChannelStrip(i, false);
        }
    }

    let masterHtml = '';
    if (technicianMixMode) {
        masterHtml = createOutputStrip(activeMix - 1, 'mix');
    } else if (!musicianMode) {
        masterHtml = createChannelStrip(0, true);
    }

    // Injetar Macro Fader na string HTML se o módulo estiver carregado e estivermos EXCLUSIVAMENTE na tela principal (CH 1-32)
    if (typeof getMacroFaderHtml === 'function' && !musicianMode && !outsMode && !technicianMixMode && activeConfigChannel === null) {
        html += '<div style="flex: 0 0 55px !important; width: 55px !important; background: transparent !important;"></div>';
        html += getMacroFaderHtml();
        html += '<div style="flex: 0 0 55px !important; width: 55px !important; background: transparent !important;"></div>';
    }

    const masterContainer = document.getElementById('master-container');
    if (musicianMode) {
        if (masterContainer && typeof getVolumeGeralHtml === 'function' && window.showVolumeGeral !== false) {
            masterContainer.innerHTML = getVolumeGeralHtml();
            masterContainer.style.cssText = 'display:flex !important; flex-shrink:0 !important; order:1 !important; border-left:1px solid #000; background:#111; align-items:stretch;';
        } else if (masterContainer) {
            masterContainer.innerHTML = '';
            masterContainer.style.cssText = 'display:none !important;';
        }
        container.innerHTML = html;
    } else if (layoutMode === 'desktop') {
        container.innerHTML = html;
        if (masterContainer) {
            masterContainer.innerHTML = masterHtml;
            masterContainer.style.cssText = '';
        }
    } else {
        container.innerHTML = html + masterHtml;
        if (masterContainer) {
            masterContainer.innerHTML = '';
            masterContainer.style.cssText = '';
        }
    }

    // Atualiza os estados visuais
    if (outsMode && !musicianMode && !technicianMixMode) {
        for (let i = 0; i < 8; i++) {
            updateUI(`m${i}`, mixesState[i].value, mixesState[i].on, undefined);
            updateUI(`b${i}`, busesState[i].value, busesState[i].on, undefined);
        }
        for (let i = 0; i < 4; i++) {
            const stCh = 32 + (i * 2);
            const globalId = 60 + (i * 2);
            const state = channelStates[stCh];
            if (state) updateUI(globalId, state.value, state.on, undefined);
        }
    } else {
        for (let i = 0; i < NUM_CHANNELS; i++) {
            if (!isValidChannelForLayer(i)) continue;
            const state = channelStates[i];
            if (!state) continue;
            if (musicianMode || technicianMixMode) {
                updateUI(i, state[`aux${activeMix}`] || 0, state[`aux${activeMix}On`] || false, undefined);
            } else {
                updateUI(i, state.value, state.on, state.solo);
            }
            const nameEl = document.getElementById(`name${i}`);
            if (nameEl) {
                let dName = `CH ${i + 1}`;
                const globalId = i;
                if (window.resolvedNames && window.resolvedNames[globalId] && typeof window.resolvedNames[globalId].name === 'string') {
                    dName = window.resolvedNames[globalId].name;
                }
                nameEl.innerText = dName;
            }
        }
    }

    // CORREÇÃO: Atualiza o fader master do Mix se estivermos em modo Mix
    if (technicianMixMode || musicianMode) {
        const mixIdx = activeMix - 1;
        updateUI(`m${mixIdx}`, mixesState[mixIdx].value, mixesState[mixIdx].on, undefined);
    }
    if (!technicianMixMode || !outsMode) {
        updateUI('master', masterState.value, masterState.on, undefined);
    }

    // Inicializa os indicadores de Pan (apenas no layout desktop)
    if (layoutMode === 'desktop') {
        for (let i = 0; i < NUM_CHANNELS; i++) {
            if (!isValidChannelForLayer(i)) continue;
            const s = channelStates[i];
            if (s && s.pan !== undefined) updatePanIndicator(i, s.pan);
        }
        // ST IN (globais 60-67)
        for (let stGlobal = 60; stGlobal <= 67; stGlobal++) {
            const s = channelStates[32 + (stGlobal - 60)];
            if (s && s.pan !== undefined) updatePanIndicator(stGlobal, s.pan);
        }
        if (masterState.pan !== undefined) updatePanIndicator('master', masterState.pan);
    }

    // Verifica estado inicial dos solos após renderizar a UI
    checkMasterSoloIndicator();
}

/**
 * Substitui o solo: limpa todos os canais solados e ativa o solo no canal alvo.
 * Usado no mini fader (tela de config individual) para comportamento "solo replace"
 * — diferente do toggleState aditivo usado na tela principal.
 * Envia comandos sequenciais com delay de 30ms para não congestionar a fila MIDI.
 */
async function soloReplace(type, ch) {
    // Converte o identificador do canal para global ID numérico
    const targetCh = (typeof ch === 'string' && ch.startsWith('m')) ? 36 + parseInt(ch.substring(1), 10)
        : (typeof ch === 'string' && ch.startsWith('b')) ? 44 + parseInt(ch.substring(1), 10)
            : (ch === 'master' || ch === 52) ? 52
                : ch;

    const toClear = [];

    // Inputs 0-31
    for (let i = 0; i < NUM_CHANNELS; i++) {
        if (channelStates[i]?.solo) toClear.push(i);
    }
    // ST IN (channelStates 32-35)
    for (let i = 0; i < 4; i++) {
        if (channelStates[32 + i]?.solo) toClear.push(60 + i * 2);
    }
    // Mixes
    for (let i = 0; i < 8; i++) {
        if (mixesState[i]?.solo) toClear.push(36 + i);
    }
    // Buses
    for (let i = 0; i < 8; i++) {
        if (busesState[i]?.solo) toClear.push(44 + i);
    }
    // Master
    if (masterState?.solo) toClear.push(52);

    // Se o alvo já está solado, apenas dessola (toggle off) — não mexe nos outros
    if (getChannelStateById(targetCh)?.solo) {
        updateUI(targetCh, undefined, undefined, false);
        if (appReady) {
            let emitCh = targetCh;
            if (targetCh === 52) emitCh = 0;
            else if (targetCh >= 36 && targetCh <= 43) emitCh = 40 + (targetCh - 36);
            else if (targetCh >= 44 && targetCh <= 51) emitCh = 48 + (targetCh - 44);
            socket.emit('control', { type, channel: emitCh, value: 0 });
        }
        return;
    }

    // Remove o alvo da lista para evitar flicker (desligar e religar)
    const filtered = toClear.filter(id => id !== targetCh);

    console.log(`[SOLO REPLACE] Alvo: ${targetCh}. Limpando solo de:`, filtered);

    // Desliga todos os outros solados
    for (const globalId of filtered) {
        updateUI(globalId, undefined, undefined, false);
        if (appReady) {
            let emitCh = globalId;
            if (globalId === 52) emitCh = 0;
            else if (globalId >= 36 && globalId <= 43) emitCh = 40 + (globalId - 36);
            else if (globalId >= 44 && globalId <= 51) emitCh = 48 + (globalId - 44);
            socket.emit('control', { type, channel: emitCh, value: 0 });
        }
        await new Promise(r => setTimeout(r, 30));
    }

    // Solo o alvo
    updateUI(targetCh, undefined, undefined, true);
    if (appReady) {
        let emitCh = targetCh;
        if (targetCh === 52) emitCh = 0;
        else if (targetCh >= 36 && targetCh <= 43) emitCh = 40 + (targetCh - 36);
        else if (targetCh >= 44 && targetCh <= 51) emitCh = 48 + (targetCh - 44);
        socket.emit('control', { type, channel: emitCh, value: 1 });
    }
}

/**
 * Verifica se há canais com solo ativo e atualiza o indicador no botão SOLO do master.
 * Roda no frontend puro, sem tráfego MIDI extra.
 */
function checkMasterSoloIndicator() {
    const hasSolo = (typeof channelStates !== 'undefined' && channelStates.some(s => s && !!s.solo)) ||
                    (typeof mixesState !== 'undefined' && mixesState.some(s => s && !!s.solo)) ||
                    (typeof busesState !== 'undefined' && busesState.some(s => s && !!s.solo));
    const btn = document.getElementById('master-solo-btn');
    if (!btn) return;
    if (hasSolo) {
        btn.classList.add('master-solo-alert');
        btn.disabled = false; // Habilita o clique quando há algo a limpar
    } else {
        btn.classList.remove('master-solo-alert');
        btn.disabled = true;  // Desabilita quando não há solos ativos
    }
}
window.checkMasterSoloIndicator = checkMasterSoloIndicator;

/**
 * Desativa o solo de todos os canais que estão solados, enviando os comandos
 * de forma sequencial com delay de 30ms entre cada um para evitar
 * congestionamento na fila MIDI (mesmo padrão das macros).
 */
async function clearAllSolos() {
    const soloedChannels = [];
    if (typeof channelStates !== 'undefined') {
        for (let i = 0; i < NUM_CHANNELS; i++) {
            if (channelStates[i] && !!channelStates[i].solo) {
                soloedChannels.push({ id: i, emitCh: i });
            }
        }
        for (let i = 0; i < 8; i++) {
            if (channelStates[32 + i] && !!channelStates[32 + i].solo) {
                soloedChannels.push({ id: 32 + i, emitCh: 60 + i * 2 });
            }
        }
    }
    if (typeof mixesState !== 'undefined') {
        for (let i = 0; i < 8; i++) {
            if (mixesState[i] && !!mixesState[i].solo) {
                soloedChannels.push({ id: 36 + i, emitCh: 40 + i });
            }
        }
    }
    if (typeof busesState !== 'undefined') {
        for (let i = 0; i < 8; i++) {
            if (busesState[i] && !!busesState[i].solo) {
                soloedChannels.push({ id: 44 + i, emitCh: 48 + i });
            }
        }
    }
    if (soloedChannels.length === 0) return;

    console.log(`[MASTER SOLO] Limpando solo de ${soloedChannels.length} canal(is):`, soloedChannels);

    // Desativa o botão imediatamente para evitar cliques duplos
    const btn = document.getElementById('master-solo-btn');
    if (btn) { btn.disabled = true; btn.classList.remove('master-solo-alert'); }

    for (const item of soloedChannels) {
        // Atualiza UI local imediatamente (sem esperar confirmação da mesa)
        updateUI(item.id, undefined, undefined, false);
        // Envia comando MIDI via socket
        if (appReady) {
            socket.emit('control', { type: 'kSetupSoloChOn/kSoloChOn', channel: item.emitCh, value: 0 });
        }
        // Delay entre envios para não congestionar a fila
        await new Promise(r => setTimeout(r, 30));
    }
}
window.clearAllSolos = clearAllSolos;

/**
 * Abre o modal de configuração da posição dos medidores.
 * Ao abrir não envia nada à mesa — somente sincroniza o estado já conhecido.
 */
window.openMeterConfigModal = function (target) {
    const modal = document.getElementById('meterConfigModal');
    if (!modal) return;
    // Sincroniza os botões ativos com o último estado conhecido antes de exibir.
    if (typeof window.updateMeterConfigModalUI === 'function') {
        window.updateMeterConfigModalUI('channels', window.currentMeterPosChannels || 'pre');
        window.updateMeterConfigModalUI('master', window.currentMeterPosMaster || 'pre');
    }
    modal.style.display = 'flex';
    console.log(`[MEDIDORES CONFIG] Modal aberto (${target}).`);
};

/**
 * Atualiza o texto do botão indicador de medidores no canal Master (Desktop)
 * e o botão ativo do modal de configuração de medidores.
 * @param {'master' | 'channels'} target 
 * @param {number | string} mode (0/pre_eq => "PRE EQ", 1/pre => "PRE", 2/post => "POST")
 */
window.updateMeterIndicatorUI = function (target, mode) {
    let label = 'PRE';
    let modeKey = 'pre';
    if (mode === 0 || mode === '00' || mode === 'pre_eq') { label = 'PREEQ'; modeKey = 'pre_eq'; }
    else if (mode === 1 || mode === '01' || mode === 'pre' || mode === 'pre_fader') { label = 'PRE'; modeKey = 'pre'; }
    else if (mode === 2 || mode === '02' || mode === 'post' || mode === 'post_fader') { label = 'POST'; modeKey = 'post'; }

    if (target === 'master') {
        window.currentMeterPosMasterLabel = label;
        window.currentMeterPosMaster = modeKey;
        document.querySelectorAll('.desk-master-meters-toggle .master-badge').forEach(el => {
            el.textContent = label;
        });
    } else {
        window.currentMeterPosChannelsLabel = label;
        window.currentMeterPosChannels = modeKey;
        document.querySelectorAll('.desk-master-meters-toggle .channels-badge').forEach(el => {
            el.textContent = label;
        });
    }

    const btnId = target === 'master' ? 'master-meter-indicator-btn' : 'channels-meter-indicator-btn';
    const btn = document.getElementById(btnId);
    if (btn) {
        btn.textContent = label;
    }
    if (typeof window.updateMeterConfigModalUI === 'function') {
        window.updateMeterConfigModalUI(target, modeKey);
    }
    console.log(`[MEDIDORES UI] Indicador ${target} atualizado para: ${label}`);
};

/**
 * Atualiza o botão ativo (visual) do modal de configuração de medidores.
 * @param {'master' | 'channels'} target 
 * @param {string} modeKey ('pre_eq' | 'pre' | 'post')
 */
window.updateMeterConfigModalUI = function (target, modeKey) {
    const groupId = target === 'master' ? 'meterConfigMasterGroup' : 'meterConfigChannelsGroup';
    const group = document.getElementById(groupId);
    if (!group) return;
    group.querySelectorAll('.meter-config-pos-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.mode === modeKey);
    });
};

/**
 * Envia o write global de posição dos medidores (0D 03 0C) para a mesa.
 * @param {'master' | 'channels'} target 
 * @param {'pre_eq' | 'pre' | 'post'} modeKey
 */
window.setMeterPosition = function (target, modeKey) {
    const valueMap = { pre_eq: 0, pre: 1, post: 2 };
    const typeMap = {
        channels: 'kSetupMeterSetup/kMeterSetupInpPoint',
        master: 'kSetupMeterSetup/kMeterSetupOutPoint'
    };
    const value = valueMap[modeKey];
    const type = typeMap[target];
    if (typeof socket !== 'undefined' && socket && typeof socket.emit === 'function') {
        socket.emit('control', { type, channel: 0, value });
    }
    console.log(`[MEDIDORES CONFIG] Write 0D 03 0C (${type}) = ${value} (${modeKey})`);
    if (typeof window.updateMeterIndicatorUI === 'function') {
        window.updateMeterIndicatorUI(target, modeKey);
    }
};

/**
 * Abre o modal de confirmação apenas ao DESLIGAR o canal MASTER.
 * Se o canal estiver desligado, ele é ligado diretamente sem confirmação.
 */
window.confirmMasterOn = function () {
    if (!masterState.on) {
        toggleState('kStereoChannelOn/kChannelOn', 'master');
        return;
    }

    ConfirmModal.show({
        title: 'DESLIGAR CANAL MASTER',
        message: 'O canal master está LIGADO. Deseja DESLIGAR o áudio agora?',
        type: 'danger',
        confirmText: 'SIM, DESLIGAR',
        cancelText: 'CANCELAR'
    }).then(function (ok) {
        if (ok) toggleState('kStereoChannelOn/kChannelOn', 'master');
    });
};

