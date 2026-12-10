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

    if (val !== undefined && val !== null) {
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
        const elCardMini = document.getElementById(`mini-card${uiId}`);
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
 * Atualiza dinamicamente os badges de patch no layout desktop.
 */
function updateDesktopPatchBadges() {
    if (layoutMode !== 'desktop' || !window.PatchRegistry) return;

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
    if (window.resolvedNames && window.resolvedNames[globalId]) {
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
            <div class="mobile-meter-bg left"><div class="mobile-meter-curtain"></div></div>
            <div class="mobile-meter-bg right"><div class="mobile-meter-curtain"></div></div>
            ` : `
            <div class="mobile-meter-bg"><div class="mobile-meter-curtain"></div></div>
            `}
            ${getMobileScaleHTML()}
            ${onTop ? onBtn : ''}
            <div class="ch-clickable-zone top" onclick="${pfx && pfx === 'mini-' && config.type === 'main' ? 'openNameEditor()' : configAction}">
                <h2 class="card-title">${title}</h2>
                <div id="${nameId}" class="ch-name">${name}</div>
            </div>
            
            ${hasSolo ? `<button id="${soloId}" class="btn-state" onclick="${pfx === 'mini-' ? `soloReplace('kSetupSoloChOn/kSoloChOn', ${evtCh})` : `toggleState('kSetupSoloChOn/kSoloChOn', ${evtCh})`}">Solo</button>` : isMaster ? `<button id="master-solo-btn" class="btn-state" disabled onclick="clearAllSolos()">SOLO</button>` : config.topExtraHtml !== undefined ? config.topExtraHtml : ''}
            ${!onTop ? onBtn : ''}
            ${isMaster ? `
            <button class="btn-state mobile-master-medidores-btn" onclick="openMeterConfigModal('master')">MEDIDORES</button>
            ` : ''}

            <div class="nudge-zone" onpointerdown="${onNudgeStartAction}(${evtCh}, 1)" onpointerup="${onNudgeStopAction}()" onpointerleave="${onNudgeStopAction}()" onpointercancel="${onNudgeStopAction}()" oncontextmenu="return false;" onclick="event.stopPropagation()">
                <button class="btn-nudge pointer-none">+</button>
            </div>
            
            <div class="fader-rotated-container">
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
    if (window.resolvedNames && window.resolvedNames[globalId]) {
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
    if (window.resolvedNames && window.resolvedNames[configId]) {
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
    if (window.resolvedNames && window.resolvedNames[configId]) {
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
            <div class="mobile-meter-bg left"><div class="mobile-meter-curtain"></div></div>
            <div class="mobile-meter-bg right"><div class="mobile-meter-curtain"></div></div>
            ` : `
            <div class="mobile-meter-bg"><div class="mobile-meter-curtain"></div></div>
            `}
            ${getMobileScaleHTML()}
            <div class="ch-clickable-zone top" onclick="${idPrefix ? "" : `openChannelConfig(event, ${configId})`}">
                <h2 class="card-title" style="color: ${type === 'mix' ? '#ffcc00' : type === 'bus' ? '#00ffcc' : '#ff00ff'}">${title}</h2>
                <div id="${pfx}name${prefix}${i}" class="ch-name">${nameDiv}</div>
            </div>
            
            <button id="${pfx}solo${prefix}${i}" class="btn-state" onclick="${pfx === 'mini-' ? `soloReplace('kSetupSoloChOn/kSoloChOn', ${actionCh})` : `toggleState('kSetupSoloChOn/kSoloChOn', ${actionCh})`}">Solo</button>
            <button id="${pfx}on${prefix}${i}" class="btn-state" onclick="toggleState('${cmdPrefix}ChannelOn/kChannelOn', ${actionCh})">On</button>
            ${type === 'mix' && idPrefix === 'mini-' ? `<button class="btn-state mobile-master-medidores-btn" onclick="openAuxConfigModal(${i})">POSIÇÃO</button>` : ''}

            <div class="nudge-zone" onpointerdown="startNudge(${actionCh}, 1)" onpointerup="stopNudge()" onpointerleave="stopNudge()" onpointercancel="stopNudge()" oncontextmenu="return false;" onclick="event.stopPropagation()">
                <button class="btn-nudge pointer-none">+</button>
            </div>
            
            <div class="fader-rotated-container">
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
                if (window.resolvedNames && window.resolvedNames[globalId]) {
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
    const hasSolo = channelStates.some(s => s && !!s.solo);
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

/**
 * Desativa o solo de todos os canais que estão solados, enviando os comandos
 * de forma sequencial com delay de 30ms entre cada um para evitar
 * congestionamento na fila MIDI (mesmo padrão das macros).
 */
async function clearAllSolos() {
    const soloedChannels = [];
    for (let i = 0; i < NUM_CHANNELS; i++) {
        if (channelStates[i] && !!channelStates[i].solo) {
            soloedChannels.push(i);
        }
    }
    if (soloedChannels.length === 0) return;

    console.log(`[MASTER SOLO] Limpando solo de ${soloedChannels.length} canal(is):`, soloedChannels);

    // Desativa o botão imediatamente para evitar cliques duplos
    const btn = document.getElementById('master-solo-btn');
    if (btn) { btn.disabled = true; btn.classList.remove('master-solo-alert'); }

    for (const ch of soloedChannels) {
        // Atualiza UI local imediatamente (sem esperar confirmação da mesa)
        updateUI(ch, undefined, undefined, false);
        // Envia comando MIDI via socket
        if (appReady) {
            socket.emit('control', { type: 'kSetupSoloChOn/kSoloChOn', channel: ch, value: 0 });
        }
        // Delay entre envios para não congestionar a fila
        await new Promise(r => setTimeout(r, 30));
    }
}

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
    } else {
        window.currentMeterPosChannelsLabel = label;
        window.currentMeterPosChannels = modeKey;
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
    if (value === undefined || !type) return;
    socket.emit('control', { type, channel: 0, value });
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

