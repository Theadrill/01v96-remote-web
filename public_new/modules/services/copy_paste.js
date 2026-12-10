// ============================================================
// Motor de Copiar e Colar Contextual
// ============================================================

// Dicionário Centralizado de Mensagens
const CLIPBOARD_MESSAGES = {
    copied: (source) => source.toUpperCase() + ' COPIADO COM SUCESSO!',
    pasted: (target) => target.toUpperCase() + ' COLADO COM SUCESSO!',
    empty: () => 'NENHUM DADO COPIADO NA MEMORIA!',
    incompatible: (source, expectedScreen) => 'ERRO: DADOS NA MEMORIA SAO DO ' + source.toUpperCase() + '. ABRA ' + expectedScreen.toUpperCase() + ' PARA COLAR!',
    error: (msg) => 'ERRO: ' + msg.toUpperCase()
};

// Blacklist de Telas
window.COPY_PASTE_BLACKLIST = ['main', 'outs', 'musician'];

window.isCopyPasteAllowedForView = function(viewMode) {
    if (!viewMode) return false;
    return !window.COPY_PASTE_BLACKLIST.includes(viewMode);
};

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function compactUpper(str) {
    return String(str || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function normalizeChannelId(chOrId) {
    if (chOrId === null || chOrId === undefined) return null;
    if (typeof chOrId === 'number') {
        return !isNaN(chOrId) ? chOrId : null;
    }
    if (typeof chOrId === 'string') {
        const trimmed = chOrId.trim();
        if (!trimmed) return null;
        const lower = trimmed.toLowerCase();
        if (lower === 'master' || lower === "'master'") return 52;
        if (/^m[0-7]$/.test(lower)) return 36 + parseInt(lower.substring(1), 10);
        if (/^b[0-7]$/.test(lower)) return 44 + parseInt(lower.substring(1), 10);
        if (/^st[0-3]$/.test(lower)) return 60 + (parseInt(lower.substring(2), 10) * 2);

        const upper = trimmed.toUpperCase();
        if (upper === 'MASTER') return 52;
        if (/^CH([1-9]|[12]\d|3[0-2])$/.test(upper)) return parseInt(upper.substring(2), 10) - 1;
        if (/^MIX[1-8]$/.test(upper)) return 35 + parseInt(upper.substring(3), 10);
        if (/^BUS[1-8]$/.test(upper)) return 43 + parseInt(upper.substring(3), 10);

        const parsed = parseInt(trimmed, 10);
        return !isNaN(parsed) ? parsed : null;
    }
    return null;
}

function supportsEQCopy(ch) {
    const id = normalizeChannelId(ch);
    if (id === null) return false;
    return (id >= 0 && id <= 31) || (id >= 36 && id <= 43) || (id >= 44 && id <= 51) || id === 52 || (id >= 60 && id <= 67);
}

function supportsFullChannelCopy(ch) {
    const id = normalizeChannelId(ch);
    if (id === null) return false;
    return (id >= 0 && id <= 31) || (id >= 60 && id <= 67);
}

// Helper para obter o nome dinâmico da mix (ex: MIX 1 ou MIX 1 (Voz))
function getMixDisplayName(mixNumber) {
    let name = 'MIX ' + mixNumber;
    const globalMixId = 35 + mixNumber;
    if (window.resolvedNames && window.resolvedNames[globalMixId] && typeof window.resolvedNames[globalMixId].name === 'string') {
        const mName = window.resolvedNames[globalMixId].name.trim();
        name = (mName && compactUpper(mName) !== compactUpper(name)) ? ('MIX ' + mixNumber + ' (' + mName + ')') : ('MIX ' + mixNumber);
    } else if (typeof mixesState !== 'undefined' && mixesState[mixNumber - 1] && mixesState[mixNumber - 1].name) {
        const sName = String(mixesState[mixNumber - 1].name).trim();
        name = (sName && compactUpper(sName) !== compactUpper(name)) ? ('MIX ' + mixNumber + ' (' + sName + ')') : ('MIX ' + mixNumber);
    }
    return name;
}

function getChannelDisplayName(chOrId) {
    const ch = normalizeChannelId(chOrId);
    if (ch === null) return '';
    if (ch >= 36 && ch <= 43) {
        return getMixDisplayName(ch - 35);
    }
    let name = '';
    let hasResolved = false;
    const stateRef = typeof getChannelStateById === 'function' ? getChannelStateById(ch) : null;
    if (window.resolvedNames && window.resolvedNames[ch] && typeof window.resolvedNames[ch].name === 'string') {
        name = window.resolvedNames[ch].name.trim();
        hasResolved = true;
    } else if (stateRef && typeof stateRef.name === 'string' && stateRef.name) {
        name = stateRef.name.trim();
    }

    let label;
    if (ch >= 0 && ch <= 31 && stateRef && stateRef.paired && ch % 2 === 0) {
        label = 'CH ' + (ch + 1) + ' + ' + (ch + 2);
    } else if (typeof window.getChannelLabel === 'function') {
        label = window.getChannelLabel(ch);
    } else if (ch === 52) {
        label = 'MASTER';
    } else if (ch >= 44 && ch <= 51) {
        label = 'BUS ' + (ch - 43);
    } else if (ch >= 60 && ch <= 67) {
        label = 'ST IN ' + (Math.floor((ch - 60) / 2) + 1);
    } else {
        label = 'CH ' + (ch + 1);
    }

    const isDefaultMaster = (ch === 52 && !hasResolved && name.toUpperCase() === 'ST');
    if (name && compactUpper(name) !== compactUpper(label) && !isDefaultMaster) {
        return label + ' (' + name + ')';
    }
    return label;
}

// Buffer de Clipboard Contextual
window.contextClipboard = {
    type: null,
    sourceId: null,
    sourceName: null,
    expectedScreen: null,
    data: null,
    validateTarget: null,
    pasteHandler: null
};

/**
 * Despacha uma fila de comandos de controle via socket sequencialmente
 * com delay seguro (padrão: 20ms) para proteção do processador da 01V96.
 */
function dispatchThrottledCommands(commands, onComplete, intervalMs) {
    var delay = (typeof intervalMs === 'number') ? intervalMs : 20;
    if (!commands || commands.length === 0) {
        if (typeof onComplete === 'function') onComplete();
        return;
    }

    commands.forEach(function(cmd, index) {
        setTimeout(function() {
            if (cmd.type && cmd.channel !== undefined) {
                socket.emit('control', { type: cmd.type, channel: cmd.channel, value: cmd.value });
            }
            if (typeof cmd.onExecute === 'function') {
                cmd.onExecute();
            }
            if (index === commands.length - 1 && typeof onComplete === 'function') {
                onComplete();
            }
        }, index * delay);
    });
}

// --- HANDLER ESPECÍFICO: SENDS ON FADERS (MIX 1-8) ---

function copySendsOnFaders(auxIdx) {
    const channelsData = [];
    for (let i = 0; i < 32; i++) {
        const state = getChannelStateById(i);
        const level = (state && state['aux' + auxIdx] !== undefined) ? state['aux' + auxIdx] : 0;
        const on = (state && state['aux' + auxIdx + 'On'] !== undefined) ? !!state['aux' + auxIdx + 'On'] : false;
        const pre = (state && state['aux' + auxIdx + 'Pre'] !== undefined) ? !!state['aux' + auxIdx + 'Pre'] : true;
        channelsData.push({ ch: i, level, on, pre });
    }

    const sourceName = getMixDisplayName(auxIdx);

    window.contextClipboard = {
        type: 'sends_on_faders',
        sourceId: auxIdx,
        sourceName: sourceName,
        expectedScreen: 'BARRAMENTO MIX / FONE',
        data: channelsData,
        validateTarget: function() {
            if (typeof technicianMixMode !== 'undefined' && technicianMixMode && activeMix >= 1 && activeMix <= 8) return true;
            if (activeConfigChannel !== null && activeConfigChannel >= 36 && activeConfigChannel <= 43 && activeConfigTab === 'aux') return true;
            return false;
        },
        pasteHandler: function(targetAuxIdx) { executePasteSendsOnFaders(targetAuxIdx); }
    };

    if (typeof OverlayInfo !== 'undefined') {
        OverlayInfo.show('copied', CLIPBOARD_MESSAGES.copied(sourceName));
    }
    window.updateCopyPasteUIState();
}

function executePasteSendsOnFaders(targetMix) {
    var sourceName = window.contextClipboard.sourceName;
    var targetName = getMixDisplayName(targetMix);

    window.ConfirmModal.show({
        title: 'Colar Mix / Fone',
        message: 'Deseja colar as definições da <b>' + sourceName + '</b> na <b>' + targetName + '</b>?<br><br><small style="color:#aaa;">Os 32 canais receberão os mesmos níveis e estados ON/OFF.</small>',
        type: 'primary',
        confirmText: 'SIM, COLAR',
        cancelText: 'CANCELAR'
    }).then(function(confirmed) {
        if (!confirmed) return;

        var items = window.contextClipboard.data;
        var commands = [];

        items.forEach(function(item) {
            var ch = item.ch;
            var state = getChannelStateById(ch);
            if (state) {
                state['aux' + targetMix] = item.level;
                state['aux' + targetMix + 'On'] = item.on;
                state['aux' + targetMix + 'Pre'] = item.pre;
            }

            commands.push({
                type: 'kInputAUX/kAUX' + targetMix + 'Level',
                channel: ch,
                value: item.level,
                onExecute: function() {
                    var fader = document.getElementById('aux_f_ch_' + ch);
                    var valDisplay = document.getElementById('aux_v_ch_' + ch);
                    if (fader) fader.value = item.level;
                    if (valDisplay) valDisplay.innerText = typeof window.rawToDb === 'function' ? window.rawToDb(item.level) : item.level;
                }
            });

            commands.push({
                type: 'kInputAUX/kAUX' + targetMix + 'On',
                channel: ch,
                value: item.on ? 1 : 0,
                onExecute: function() {
                    var btnOn = document.getElementById('aux_on_ch_' + ch);
                    if (btnOn) {
                        if (item.on) {
                            btnOn.classList.add('on-active');
                        } else {
                            btnOn.classList.remove('on-active');
                        }
                    }
                }
            });

            commands.push({
                type: 'kInputAUX/kAUX' + targetMix + 'Pre',
                channel: ch,
                value: item.pre ? 1 : 0
            });
        });

        dispatchThrottledCommands(commands, function() {
            if (typeof OverlayInfo !== 'undefined') {
                OverlayInfo.show('success', CLIPBOARD_MESSAGES.pasted(targetName));
            }
        }, 20);
    });
}

// --- HANDLER ESPECÍFICO: INPUT CHANNEL AUX SENDS (CH 0-31, 60-67) ---

function copyInputChannelAuxSends(ch) {
    const state = getChannelStateById(ch);
    if (!state) return;

    const channelsData = [];
    for (let i = 1; i <= 8; i++) {
        const currentVal = (state['aux' + i] !== undefined) ? state['aux' + i] : 0;
        const isOn = (state['aux' + i + 'On'] !== undefined) ? !!state['aux' + i + 'On'] : false;
        const isPre = (state['aux' + i + 'Pre'] !== undefined) ? !!state['aux' + i + 'Pre'] : true;
        channelsData.push({ aux: i, level: currentVal, on: isOn, pre: isPre });
    }

    const sourceName = getChannelDisplayName(ch);

    window.contextClipboard = {
        type: 'input_channel_aux_sends',
        sourceId: ch,
        sourceName: sourceName,
        expectedScreen: 'AUX DO CANAL',
        data: channelsData,
        validateTarget: function() {
            return (typeof activeConfigTab !== 'undefined' && activeConfigTab === 'aux' && typeof activeConfigChannel !== 'undefined' && activeConfigChannel !== null && ((activeConfigChannel >= 0 && activeConfigChannel <= 31) || (activeConfigChannel >= 60 && activeConfigChannel <= 67)));
        },
        pasteHandler: function(targetCh) { executePasteInputChannelAuxSends(targetCh); }
    };

    if (typeof OverlayInfo !== 'undefined') {
        OverlayInfo.show('copied', CLIPBOARD_MESSAGES.copied('AUX DE ' + sourceName));
    }
    window.updateCopyPasteUIState();
}

function executePasteInputChannelAuxSends(targetCh) {
    var sourceName = window.contextClipboard.sourceName;
    var targetName = getChannelDisplayName(targetCh);

    window.ConfirmModal.show({
        title: 'Colar Envios AUX do Canal',
        message: 'Deseja colar os envios AUX de <b>' + sourceName + '</b> em <b>' + targetName + '</b>?<br><br><small style="color:#aaa;">Os 8 envios AUX receberão os mesmos níveis e estados ON/OFF.</small>',
        type: 'primary',
        confirmText: 'SIM, COLAR',
        cancelText: 'CANCELAR'
    }).then(function(confirmed) {
        if (!confirmed) return;

        var items = window.contextClipboard.data;
        var commands = [];

        items.forEach(function(item) {
            var state = getChannelStateById(targetCh);
            if (state) {
                state['aux' + item.aux] = item.level;
                state['aux' + item.aux + 'On'] = item.on;
                state['aux' + item.aux + 'Pre'] = item.pre;
            }

            commands.push({
                type: 'kInputAUX/kAUX' + item.aux + 'Level',
                channel: targetCh,
                value: item.level,
                onExecute: function() {
                    if (activeConfigChannel === targetCh && activeConfigTab === 'aux') {
                        var fader = document.getElementById('aux_f_' + item.aux);
                        var valDisplay = document.getElementById('aux_v_' + item.aux);
                        if (fader) fader.value = item.level;
                        if (valDisplay) valDisplay.innerText = typeof window.rawToDb === 'function' ? window.rawToDb(item.level) : item.level;
                    }
                }
            });

            commands.push({
                type: 'kInputAUX/kAUX' + item.aux + 'On',
                channel: targetCh,
                value: item.on ? 1 : 0,
                onExecute: function() {
                    if (activeConfigChannel === targetCh && activeConfigTab === 'aux') {
                        var btnOn = document.getElementById('aux_on_' + item.aux);
                        if (btnOn) {
                            if (item.on) {
                                btnOn.classList.add('on-active');
                            } else {
                                btnOn.classList.remove('on-active');
                            }
                        }
                    }
                }
            });

            commands.push({
                type: 'kInputAUX/kAUX' + item.aux + 'Pre',
                channel: targetCh,
                value: item.pre ? 1 : 0
            });
        });

        dispatchThrottledCommands(commands, function() {
            if (typeof OverlayInfo !== 'undefined') {
                OverlayInfo.show('success', CLIPBOARD_MESSAGES.pasted('AUX DE ' + targetName));
            }
        }, 20);
    });
}

// --- HANDLER ESPECÍFICO: DYNAMICS (GATE & COMPRESSOR) ---

function copyDynamics(ch) {
    const state = getChannelStateById(ch);
    if (!state) return;

    const sourceName = getChannelDisplayName(ch);

    window.contextClipboard = {
        type: 'dynamics',
        sourceId: ch,
        sourceName: sourceName,
        expectedScreen: 'DYNAMICS (GATE / COMPRESSOR)',
        data: {
            gate: (state && state.gate) ? JSON.parse(JSON.stringify(state.gate)) : null,
            comp: (state && state.comp) ? JSON.parse(JSON.stringify(state.comp)) : null
        },
        validateTarget: function() {
            return (typeof activeConfigTab !== 'undefined' && activeConfigTab === 'dyn' && typeof activeConfigChannel !== 'undefined' && activeConfigChannel !== null && (activeConfigChannel <= 31 || (activeConfigChannel >= 36 && activeConfigChannel <= 52)));
        },
        pasteHandler: function(targetCh) { executePasteDynamics(targetCh); }
    };

    if (typeof OverlayInfo !== 'undefined') {
        OverlayInfo.show('copied', CLIPBOARD_MESSAGES.copied('DYNAMICS DE ' + sourceName));
    }
    window.updateCopyPasteUIState();
}

function executePasteDynamics(targetCh) {
    var sourceName = window.contextClipboard.sourceName;
    var targetName = getChannelDisplayName(targetCh);

    window.ConfirmModal.show({
        title: 'Colar Definições de Dinâmica',
        message: 'Deseja colar as definições de Dinâmica de <b>' + sourceName + '</b> em <b>' + targetName + '</b>?<br><br><small style="color:#aaa;">Os parâmetros de Gate e Compressor serão aplicados.</small>',
        type: 'primary',
        confirmText: 'SIM, COLAR',
        cancelText: 'CANCELAR'
    }).then(function(confirmed) {
        if (!confirmed) return;

        var state = getChannelStateById(targetCh);
        var commands = [];

        // Gate (apenas canais de entrada 0..31)
        if (targetCh <= 31 && window.contextClipboard.data.gate) {
            state.gate = JSON.parse(JSON.stringify(window.contextClipboard.data.gate));
            commands.push({ type: 'kInputGate/kGateOn', channel: targetCh, value: state.gate.on ? 1 : 0 });
            commands.push({ type: 'kInputGate/kGateThreshold', channel: targetCh, value: state.gate.thresh });
            commands.push({ type: 'kInputGate/kGateRange', channel: targetCh, value: state.gate.range });
            commands.push({ type: 'kInputGate/kGateAttack', channel: targetCh, value: state.gate.attack });
            commands.push({ type: 'kInputGate/kGateHold', channel: targetCh, value: state.gate.hold });
            commands.push({ type: 'kInputGate/kGateDecay', channel: targetCh, value: state.gate.decay });
        }

        // Compressor
        if (window.contextClipboard.data.comp) {
            state.comp = JSON.parse(JSON.stringify(window.contextClipboard.data.comp));
            var prefix = typeof window.getChannelParamPrefix === 'function' ? window.getChannelParamPrefix(targetCh) : 'kInput';
            commands.push({ type: prefix + 'Comp/kCompOn', channel: targetCh, value: state.comp.on ? 1 : 0 });
            commands.push({ type: prefix + 'Comp/kCompThreshold', channel: targetCh, value: state.comp.thresh });
            commands.push({ type: prefix + 'Comp/kCompRatio', channel: targetCh, value: state.comp.ratio });
            commands.push({ type: prefix + 'Comp/kCompAttack', channel: targetCh, value: state.comp.attack });
            commands.push({ type: prefix + 'Comp/kCompRelease', channel: targetCh, value: state.comp.release });
            commands.push({ type: prefix + 'Comp/kCompGain', channel: targetCh, value: state.comp.gain });
            commands.push({ type: prefix + 'Comp/kCompKnee', channel: targetCh, value: state.comp.knee });
        }

        var updateUI = function() {
            if (activeConfigChannel === targetCh && activeConfigTab === 'dyn') {
                if (targetCh <= 31 && state.gate) {
                    var gateOnBtn = document.getElementById('gateOn');
                    if (gateOnBtn) gateOnBtn.classList.toggle('active', !!state.gate.on);

                    var gateSliders = {
                        'gateThreshSl': state.gate.thresh,
                        'gateRangeSl': state.gate.range,
                        'gateAttackSl': state.gate.attack,
                        'gateHoldSl': state.gate.hold,
                        'gateDecaySl': state.gate.decay
                    };
                    Object.keys(gateSliders).forEach(function(id) {
                        var sl = document.getElementById(id);
                        if (sl) {
                            sl.value = gateSliders[id];
                            sl.dispatchEvent(new Event('input'));
                        }
                    });
                }

                if (state.comp) {
                    var compOnBtn = document.getElementById('compOn');
                    if (compOnBtn) compOnBtn.classList.toggle('active', !!state.comp.on);

                    var compSliders = {
                        'compThreshSl': state.comp.thresh,
                        'compRatioSl': state.comp.ratio,
                        'compAttackSl': state.comp.attack,
                        'compReleaseSl': state.comp.release,
                        'compGainSl': state.comp.gain,
                        'compKneeSl': state.comp.knee
                    };
                    Object.keys(compSliders).forEach(function(id) {
                        var sl = document.getElementById(id);
                        if (sl) {
                            sl.value = compSliders[id];
                            sl.dispatchEvent(new Event('input'));
                        }
                    });
                }
            }
        };

        dispatchThrottledCommands(commands, function() {
            updateUI();
            if (typeof OverlayInfo !== 'undefined') {
                OverlayInfo.show('success', CLIPBOARD_MESSAGES.pasted('DYNAMICS DE ' + targetName));
            }
        }, 20);
    });
}

// --- HANDLER ESPECÍFICO: ROUTING / ETC ---

function copyRouting(ch) {
    var state = getChannelStateById(ch);
    if (ch >= 44 && ch <= 51) {
        state = (typeof busesState !== 'undefined' && busesState[ch - 44]) ? busesState[ch - 44] : state;
    }
    if (!state) return;

    var sourceName = getChannelDisplayName(ch);

    var hasInsertOut = false;
    if (window.globalOutPatches) {
        var targetSrcNormal = ch + 31;
        var targetSrcFx = ch + 13;

        for (var p = 0; p < 4; p++) {
            if (window.globalOutPatches.omni && window.globalOutPatches.omni[p] === targetSrcNormal) { hasInsertOut = true; break; }
        }
        if (!hasInsertOut) {
            for (var p = 0; p < 8; p++) {
                if (window.globalOutPatches.adat && window.globalOutPatches.adat[p] === targetSrcNormal) { hasInsertOut = true; break; }
            }
        }
        if (!hasInsertOut) {
            for (var p = 0; p < 16; p++) {
                if (window.globalOutPatches.slot && window.globalOutPatches.slot[p] === targetSrcNormal) { hasInsertOut = true; break; }
            }
        }
        if (!hasInsertOut) {
            for (var p = 0; p < 2; p++) {
                if (window.globalOutPatches['2tr'] && window.globalOutPatches['2tr'][p] === targetSrcNormal) { hasInsertOut = true; break; }
            }
        }
        if (!hasInsertOut) {
            for (var p = 0; p < 8; p++) {
                if (window.globalOutPatches.fx && window.globalOutPatches.fx[p] === targetSrcFx) { hasInsertOut = true; break; }
            }
        }
    }

    window.contextClipboard = {
        type: 'routing',
        sourceId: ch,
        sourceName: sourceName,
        expectedScreen: 'ROUTING / ETC',
        data: {
            patch: (state && state.patch !== undefined ? state.patch : null),
            pan: (state && state.pan !== undefined ? state.pan : 0),
            buses: (state && state.buses ? [...state.buses] : new Array(8).fill(false)),
            stereo: (state && state.stereo !== undefined ? !!state.stereo : true),
            insert: (state && state.insert ? JSON.parse(JSON.stringify(state.insert)) : null)
        },
        validateTarget: function() {
            return (typeof activeConfigTab !== 'undefined' && activeConfigTab === 'etc' && typeof activeConfigChannel !== 'undefined' && activeConfigChannel !== null && ((activeConfigChannel >= 0 && activeConfigChannel <= 31) || (activeConfigChannel >= 44 && activeConfigChannel <= 51) || (activeConfigChannel >= 60 && activeConfigChannel <= 67)));
        },
        pasteHandler: function(targetCh) { executePasteRouting(targetCh); }
    };

    if (hasInsertOut) {
        window.ConfirmModal.show({
            title: 'Aviso de Cópia',
            message: 'ROUTING de <b>' + sourceName + '</b> copiado!<br><br><small style="color:#aaa;">Nota: O <b>Insert Out</b> não foi copiado pois depende de uma porta de saída física única na mesa.</small>',
            type: 'info',
            confirmText: 'OK',
            showCancel: false
        });
    } else {
        if (typeof OverlayInfo !== 'undefined') {
            OverlayInfo.show('copied', CLIPBOARD_MESSAGES.copied('ROUTING DE ' + sourceName));
        }
    }
    window.updateCopyPasteUIState();
}

function executePasteRouting(targetCh) {
    var sourceName = window.contextClipboard.sourceName;
    var targetName = getChannelDisplayName(targetCh);

    window.ConfirmModal.show({
        title: 'Colar Definições de Routing',
        message: 'Deseja colar as definições de Routing de <b>' + sourceName + '</b> em <b>' + targetName + '</b>?<br><br><small style="color:#aaa;">Patch, Pan, Buses, Stereo e Configuração de Insert serão aplicados.</small>',
        type: 'primary',
        confirmText: 'SIM, COLAR',
        cancelText: 'CANCELAR'
    }).then(function(confirmed) {
        if (!confirmed) return;

        var data = window.contextClipboard.data;
        var commands = [];

        if ((targetCh >= 0 && targetCh <= 31) || (targetCh >= 60 && targetCh <= 67)) {
            var state = getChannelStateById(targetCh);

            if (data.patch !== null && data.patch !== undefined) {
                state.patch = data.patch;
                commands.push({ type: 'kChannelInput/kChannelIn', channel: targetCh, value: data.patch });
            }
            if (data.pan !== undefined) {
                state.pan = data.pan;
                commands.push({ type: 'kPan', channel: targetCh, value: data.pan });
            }
            if (data.buses) {
                state.buses = [...data.buses];
                for (var i = 0; i < 8; i++) {
                    commands.push({ type: 'kInputBus/kBus' + (i + 1), channel: targetCh, value: data.buses[i] ? 1 : 0 });
                }
            }
            if (data.stereo !== undefined) {
                state.stereo = !!data.stereo;
                commands.push({ type: 'kInputBus/kStereo', channel: targetCh, value: data.stereo ? 1 : 0 });
            }
            if (targetCh <= 31 && data.insert) {
                if (!state.insert) state.insert = {};
                state.insert.on = !!data.insert.on;
                state.insert.position = data.insert.position || 0;
                state.insert.patch_in = data.insert.patch_in || 0;
                commands.push({ type: 'kInputInsert/kInsertOn', channel: targetCh, value: data.insert.on ? 1 : 0 });
                commands.push({ type: 'kInputInsert/kInsertLocInsert', channel: targetCh, value: data.insert.position || 0 });
                commands.push({ type: 'kChannelInsertIn/kInsertIn', channel: targetCh, value: data.insert.patch_in || 0 });
            }
        }

        if (targetCh >= 44 && targetCh <= 51) {
            var busIdx = targetCh - 44;
            var busState = (typeof busesState !== 'undefined' && busesState[busIdx]) ? busesState[busIdx] : getChannelStateById(targetCh);

            if (data.stereo !== undefined) {
                busState.stereo = !!data.stereo;
                commands.push({ type: 'kBusToStereo/kBusToStereoOn', channel: targetCh, value: data.stereo ? 1 : 0 });
            }
            if (data.insert) {
                if (!busState.insert) busState.insert = {};
                busState.insert.on = !!data.insert.on;
                busState.insert.position = data.insert.position || 0;
                busState.insert.patch_in = data.insert.patch_in || 0;
                commands.push({ type: 'kBusInsert/kInsertOn', channel: targetCh, value: data.insert.on ? 1 : 0 });
                commands.push({ type: 'kBusInsert/kInsertLocInsert', channel: targetCh, value: data.insert.position || 0 });
                commands.push({ type: 'kChannelInsertIn/kInsertIn', channel: targetCh, value: data.insert.patch_in || 0 });
            }
        }

        dispatchThrottledCommands(commands, function() {
            if (activeConfigChannel === targetCh && activeConfigTab === 'etc' && typeof renderRouting === 'function') {
                renderRouting(targetCh);
            }
            if (typeof OverlayInfo !== 'undefined') {
                OverlayInfo.show('success', CLIPBOARD_MESSAGES.pasted('ROUTING DE ' + targetName));
            }
        }, 20);
    });
}

// --- DESPACHANTES GLOBAIS ---

window.copyActiveContext = function() {
    if (typeof technicianMixMode !== 'undefined' && technicianMixMode && activeMix >= 1 && activeMix <= 8) {
        copySendsOnFaders(activeMix);
        return;
    }
    if (activeConfigChannel !== null && activeConfigChannel >= 36 && activeConfigChannel <= 43 && activeConfigTab === 'aux') {
        copySendsOnFaders(activeConfigChannel - 35);
        return;
    }
    if (activeConfigChannel !== null && ((activeConfigChannel >= 0 && activeConfigChannel <= 31) || (activeConfigChannel >= 60 && activeConfigChannel <= 67)) && activeConfigTab === 'aux') {
        copyInputChannelAuxSends(activeConfigChannel);
        return;
    }
    if (activeConfigChannel !== null && (activeConfigChannel <= 31 || (activeConfigChannel >= 36 && activeConfigChannel <= 52)) && activeConfigTab === 'dyn') {
        copyDynamics(activeConfigChannel);
        return;
    }
    if (activeConfigChannel !== null && activeConfigTab === 'eq') {
        openChannelCopyOptions(activeConfigChannel);
        return;
    }
    if (activeConfigChannel !== null && ((activeConfigChannel >= 0 && activeConfigChannel <= 31) || (activeConfigChannel >= 44 && activeConfigChannel <= 51) || (activeConfigChannel >= 60 && activeConfigChannel <= 67)) && activeConfigTab === 'etc') {
        copyRouting(activeConfigChannel);
        return;
    }
    if (typeof OverlayInfo !== 'undefined') {
        OverlayInfo.show('error', CLIPBOARD_MESSAGES.error('NENHUMA TELA COPIÁVEL EM PRIMEIRO PLANO'));
    }
};

window.pasteActiveContext = function() {
    if (!window.contextClipboard || !window.contextClipboard.data) {
        if (typeof OverlayInfo !== 'undefined') {
            OverlayInfo.show('info', CLIPBOARD_MESSAGES.empty());
        }
        return;
    }

    if (typeof window.contextClipboard.validateTarget === 'function') {
        var isValid = window.contextClipboard.validateTarget();
        if (!isValid) {
            if (typeof OverlayInfo !== 'undefined') {
                OverlayInfo.show('error', CLIPBOARD_MESSAGES.incompatible(window.contextClipboard.sourceName, window.contextClipboard.expectedScreen));
            }
            return;
        }
    }

    if (typeof window.contextClipboard.pasteHandler === 'function') {
        var targetMix;
        if (window.contextClipboard.type === 'dynamics') {
            window.contextClipboard.pasteHandler(activeConfigChannel);
        } else if (window.contextClipboard.type === 'routing') {
            window.contextClipboard.pasteHandler(activeConfigChannel);
        } else if (window.contextClipboard.type === 'input_channel_aux_sends') {
            window.contextClipboard.pasteHandler(activeConfigChannel);
        } else if (window.contextClipboard.type === 'eq' || window.contextClipboard.type === 'full_channel') {
            window.contextClipboard.pasteHandler(activeConfigChannel);
        } else if (typeof technicianMixMode !== 'undefined' && technicianMixMode) {
            targetMix = activeMix;
            window.contextClipboard.pasteHandler(targetMix);
        } else if (activeConfigChannel !== null && activeConfigChannel >= 36 && activeConfigChannel <= 43 && activeConfigTab === 'aux') {
            targetMix = activeConfigChannel - 35;
            window.contextClipboard.pasteHandler(targetMix);
        }
    }
};

window.updateCopyPasteUIState = function() {
    var isValid = window.contextClipboard && typeof window.contextClipboard.validateTarget === 'function' && window.contextClipboard.validateTarget();
    var pasteDockBtn = document.getElementById('dockBtnPasteMix');
    if (pasteDockBtn) {
        if (!isValid) {
            pasteDockBtn.classList.add('disabled');
            pasteDockBtn.classList.remove('active-paste-ready');
        } else {
            pasteDockBtn.classList.remove('disabled');
            pasteDockBtn.classList.add('active-paste-ready');
        }
    }
    var pasteMobileBtn = document.getElementById('mobileMenuBtnPaste');
    if (pasteMobileBtn) {
        if (!isValid) {
            pasteMobileBtn.classList.add('disabled');
            pasteMobileBtn.classList.remove('active-paste-ready');
        } else {
            pasteMobileBtn.classList.remove('disabled');
            pasteMobileBtn.classList.add('active-paste-ready');
        }
    }
    var headerPasteBtn = document.getElementById('headerBtnPaste');
    if (headerPasteBtn) {
        var isEqCompatible = window.contextClipboard &&
            (window.contextClipboard.type === 'eq' || window.contextClipboard.type === 'full_channel') &&
            typeof window.contextClipboard.validateTarget === 'function' &&
            window.contextClipboard.validateTarget();
        headerPasteBtn.disabled = !isEqCompatible;
        headerPasteBtn.classList.toggle('eq-header-btn-paste-on', !!isEqCompatible);
        headerPasteBtn.classList.toggle('eq-header-btn-paste-off', !isEqCompatible);
    }
};

// ============================================================
// Motor de Copiar/Colar Contextual — EQ e Canal Inteiro
// ============================================================

function getChannelClipboardInfo() {
    var clip = window.contextClipboard;
    if (!clip || !clip.data) return null;
    if (clip.type !== 'eq' && clip.type !== 'full_channel') return null;
    return {
        type: clip.type,
        sourceId: clip.sourceId,
        sourceName: clip.sourceName || '',
        kindLabel: clip.type === 'full_channel' ? 'CANAL' : 'EQ'
    };
}

function canPasteToChannel(targetChOrId) {
    var targetCh = normalizeChannelId(targetChOrId);
    if (targetCh === null) return false;
    var clip = window.contextClipboard;
    if (!clip || !clip.data) return false;
    if (clip.type === 'eq') {
        return supportsEQCopy(targetCh);
    }
    if (clip.type === 'full_channel') {
        return supportsFullChannelCopy(targetCh);
    }
    return false;
}

function syncChannelUIAfterPaste(targetCh, kind) {
    var state = typeof getChannelStateById === 'function' ? getChannelStateById(targetCh) : null;

    // 1. Se o editor de canal estiver aberto no canal destino na aba EQ, atualiza engine/controles reais
    if (typeof activeConfigChannel !== 'undefined' && activeConfigChannel === targetCh &&
        typeof activeConfigTab !== 'undefined' && activeConfigTab === 'eq') {
        if (typeof window.initEQEngine === 'function') {
            window.initEQEngine(targetCh);
        }
        if (typeof window.updateEQFadersUI === 'function') {
            window.updateEQFadersUI();
        }
        var eqOn = !!(state && state.eq && state.eq.on);
        var sideBtnOn = document.getElementById('sideBtnEQOn');
        if (sideBtnOn) sideBtnOn.classList.toggle('on-active', eqOn);
        var headerBtnOn = document.getElementById('headerBtnEQOn');
        if (headerBtnOn) headerBtnOn.classList.toggle('on-active', eqOn);

        var isPhase = !!(state && state.phase);
        var sideBtnPhase = document.getElementById('sideBtnPhase');
        if (sideBtnPhase) {
            sideBtnPhase.classList.toggle('phase-inv', isPhase);
            sideBtnPhase.classList.toggle('phase-norm', !isPhase);
        }
        var headerBtnPhase = document.getElementById('headerBtnPhase');
        if (headerBtnPhase) {
            headerBtnPhase.classList.toggle('phase-inv', isPhase);
            headerBtnPhase.classList.toggle('phase-norm', !isPhase);
        }
    }

    if (kind !== 'full_channel' || !state) return;

    // 2. Atualiza MainView sem alterar ON/mute (Live Safe)
    if (typeof MainView !== 'undefined') {
        if (typeof MainView.updateChannel === 'function') {
            MainView.updateChannel(targetCh, state.value, undefined, undefined);
        }
        if (typeof MainView.updatePan === 'function' && state.pan !== undefined) {
            MainView.updatePan(targetCh, state.pan);
        }
        if (typeof MainView.getStrip === 'function') {
            var mainStrip = MainView.getStrip(targetCh);
            if (mainStrip && typeof mainStrip.refreshPatch === 'function') {
                mainStrip.refreshPatch();
            }
        }
    }

    // 3. Atualiza OutsView sem alterar ON/mute
    if (typeof OutsView !== 'undefined') {
        if (typeof OutsView.updateChannel === 'function') {
            OutsView.updateChannel(targetCh, state.value, undefined, undefined);
        }
        if (typeof OutsView.updatePan === 'function' && state.pan !== undefined) {
            OutsView.updatePan(targetCh, state.pan);
        }
        if (typeof OutsView.getStrip === 'function') {
            var outStrip = OutsView.getStrip(targetCh);
            if (outStrip && typeof outStrip.refreshPatch === 'function') {
                outStrip.refreshPatch();
            }
        }
    }

    // 4. Atualiza mini-fader no ChannelSetupCore se o canal destino estiver aberto
    if (window.ChannelSetupCore && typeof window.ChannelSetupCore.getActiveChannel === 'function' &&
        window.ChannelSetupCore.getActiveChannel() === targetCh) {
        if (typeof window.ChannelSetupCore.updateChannel === 'function') {
            window.ChannelSetupCore.updateChannel(targetCh, state.value, undefined, undefined);
        }
        if (typeof window.ChannelSetupCore.updatePan === 'function' && state.pan !== undefined) {
            window.ChannelSetupCore.updatePan(targetCh, state.pan, 'L');
        }
        if (typeof window.ChannelSetupCore.updatePatch === 'function') {
            window.ChannelSetupCore.updatePatch(targetCh);
        }
    }
}

function openChannelCopyOptions(chOrId) {
    var ch = normalizeChannelId(chOrId);
    if (ch === null || !supportsEQCopy(ch)) return undefined;

    var sourceName = getChannelDisplayName(ch);
    var allowFull = supportsFullChannelCopy(ch);

    var buttons = [
        { label: 'COPIAR APENAS EQ', type: 'info', action: 'eq' }
    ];
    if (allowFull) {
        buttons.push({ label: 'COPIAR CANAL TODO', type: 'primary', action: 'full' });
    }
    buttons.push({ label: 'CANCELAR', type: 'secondary', action: 'cancel' });

    var msg = 'O que você deseja copiar de <b>' + escapeHtml(sourceName) + '</b>?';
    if (!allowFull) {
        msg += '<br><br><small style="color:#aaa;">Cópia de canal completo está disponível para canais de entrada.</small>';
    }

    var modalApi = window.ConfirmModal;
    if (!modalApi || typeof modalApi.show !== 'function') return undefined;

    return modalApi.show({
        title: 'Opções de Cópia',
        message: msg,
        type: 'info',
        buttons: buttons
    }).then(function(result) {
        if (result === 'eq') {
            window.executeCopyEQOnly(ch);
        } else if (result === 'full' && allowFull) {
            window.executeCopyFullChannel(ch);
        }
        return result;
    });
}

window.copyEQ = function(ch) {
    return openChannelCopyOptions(ch);
};

window.executeCopyEQOnly = function(chOrId) {
    var ch = normalizeChannelId(chOrId);
    if (ch === null) return;
    var state = getChannelStateById(ch);
    if (!state) return;

    var sourceName = getChannelDisplayName(ch);

    window.contextClipboard = {
        type: 'eq',
        sourceId: ch,
        sourceName: sourceName,
        expectedScreen: 'EQUALIZADOR (EQ)',
        data: {
            mode: (state && state.eq ? state.eq.mode : 0),
            on: (state && state.eq ? !!state.eq.on : false),
            att: (state && state.att !== undefined ? state.att : 0),
            phase: (state && state.phase !== undefined ? !!state.phase : false),
            bands: (state && state.eq ? JSON.parse(JSON.stringify(state.eq)) : {})
        },
        validateTarget: function() {
            return (typeof activeConfigTab !== 'undefined' && activeConfigTab === 'eq' && typeof activeConfigChannel !== 'undefined' && activeConfigChannel !== null);
        },
        pasteHandler: function(targetCh) { executePasteEQOnly(targetCh); }
    };

    if (typeof OverlayInfo !== 'undefined') {
        OverlayInfo.show('copied', CLIPBOARD_MESSAGES.copied('EQ DE ' + sourceName));
    }
    window.updateCopyPasteUIState();
};

window.executeCopyFullChannel = function(chOrId) {
    var ch = normalizeChannelId(chOrId);
    if (ch === null || !supportsFullChannelCopy(ch)) return;
    var state = getChannelStateById(ch);
    if (!state) return;

    var sourceName = getChannelDisplayName(ch);

    window.contextClipboard = {
        type: 'full_channel',
        sourceId: ch,
        sourceName: sourceName,
        expectedScreen: 'EQUALIZADOR (EQ)',
        data: {
            value: state && state.value !== undefined ? state.value : 0,
            on: state && state.on !== undefined ? !!state.on : true,
            pan: state && state.pan !== undefined ? state.pan : 0,
            phase: state && state.phase !== undefined ? !!state.phase : false,
            att: state && state.att !== undefined ? state.att : 0,
            eq: state && state.eq ? JSON.parse(JSON.stringify(state.eq)) : {},
            gate: state && state.gate ? JSON.parse(JSON.stringify(state.gate)) : null,
            comp: state && state.comp ? JSON.parse(JSON.stringify(state.comp)) : null,
            auxSends: Array.from({ length: 8 }, function(_, i) {
                return {
                    aux: i + 1,
                    level: state && state['aux' + (i + 1)] !== undefined ? state['aux' + (i + 1)] : 0,
                    on: state && state['aux' + (i + 1) + 'On'] !== undefined ? !!state['aux' + (i + 1) + 'On'] : false,
                    pre: state && state['aux' + (i + 1) + 'Pre'] !== undefined ? !!state['aux' + (i + 1) + 'Pre'] : true
                };
            }),
            patch: state && state.patch !== undefined ? state.patch : null,
            buses: state && state.buses ? [...state.buses] : new Array(8).fill(false),
            stereo: state && state.stereo !== undefined ? !!state.stereo : true,
            insert: state && state.insert ? JSON.parse(JSON.stringify(state.insert)) : null
        },
        validateTarget: function() {
            return (typeof activeConfigTab !== 'undefined' && activeConfigTab === 'eq' && typeof activeConfigChannel !== 'undefined' && activeConfigChannel !== null && ((activeConfigChannel >= 0 && activeConfigChannel <= 31) || (activeConfigChannel >= 60 && activeConfigChannel <= 67)));
        },
        pasteHandler: function(targetCh) { executePasteFullChannel(targetCh); }
    };

    var hasInsertOut = false;
    if (window.globalOutPatches) {
        var targetSrcNormal = ch + 31;
        var targetSrcFx = ch + 13;

        for (var p = 0; p < 4; p++) {
            if (window.globalOutPatches.omni && window.globalOutPatches.omni[p] === targetSrcNormal) { hasInsertOut = true; break; }
        }
        if (!hasInsertOut) {
            for (var p = 0; p < 8; p++) {
                if (window.globalOutPatches.adat && window.globalOutPatches.adat[p] === targetSrcNormal) { hasInsertOut = true; break; }
            }
        }
        if (!hasInsertOut) {
            for (var p = 0; p < 16; p++) {
                if (window.globalOutPatches.slot && window.globalOutPatches.slot[p] === targetSrcNormal) { hasInsertOut = true; break; }
            }
        }
        if (!hasInsertOut) {
            for (var p = 0; p < 2; p++) {
                if (window.globalOutPatches['2tr'] && window.globalOutPatches['2tr'][p] === targetSrcNormal) { hasInsertOut = true; break; }
            }
        }
        if (!hasInsertOut) {
            for (var p = 0; p < 8; p++) {
                if (window.globalOutPatches.fx && window.globalOutPatches.fx[p] === targetSrcFx) { hasInsertOut = true; break; }
            }
        }
    }

    if (hasInsertOut) {
        window.ConfirmModal.show({
            title: 'Aviso de Cópia',
            message: 'CANAL <b>' + escapeHtml(sourceName) + '</b> copiado!<br><br><small style="color:#aaa;">Nota: O <b>Insert Out</b> não foi copiado pois depende de uma porta de saída física única na mesa.</small>',
            type: 'info',
            confirmText: 'OK',
            showCancel: false
        });
    } else {
        if (typeof OverlayInfo !== 'undefined') {
            OverlayInfo.show('copied', CLIPBOARD_MESSAGES.copied('CANAL ' + sourceName));
        }
    }
    window.updateCopyPasteUIState();
};

function executePasteEQOnly(targetChOrId) {
    var targetCh = normalizeChannelId(targetChOrId);
    if (targetCh === null) return;
    var sourceName = window.contextClipboard.sourceName;
    var targetName = getChannelDisplayName(targetCh);

    var modalApi = window.ConfirmModal;
    if (!modalApi || typeof modalApi.show !== 'function') return;

    modalApi.show({
        title: 'Colar Equalizador',
        message: 'Deseja colar as definições de EQ de <b>' + escapeHtml(sourceName) + '</b> em <b>' + escapeHtml(targetName) + '</b>?',
        type: 'primary',
        confirmText: 'SIM, COLAR',
        cancelText: 'CANCELAR'
    }).then(function(confirmed) {
        if (!confirmed) return;

        var data = window.contextClipboard.data;
        var state = getChannelStateById(targetCh);
        if (!state) return;
        var prefix = typeof window.getChannelParamPrefix === 'function' ? window.getChannelParamPrefix(targetCh) : 'kInput';
        var commands = [];

        if (data.bands) {
            if (!state.eq) state.eq = {};
            var bMap = [{ key: 'low', label: 'Low' }, { key: 'lowmid', label: 'LowMid' }, { key: 'himid', label: 'HiMid' }, { key: 'high', label: 'Hi' }];
            bMap.forEach(function(b) {
                var bData = data.bands[b.key];
                if (!bData) return;
                if (!state.eq[b.key]) state.eq[b.key] = {};
                if (bData.f !== undefined) {
                    state.eq[b.key].f = bData.f;
                    commands.push({ type: prefix + 'EQ/kEQ' + b.label + 'F', channel: targetCh, value: bData.f });
                }
                if (bData.g !== undefined) {
                    state.eq[b.key].g = bData.g;
                    commands.push({ type: prefix + 'EQ/kEQ' + b.label + 'G', channel: targetCh, value: bData.g });
                }
                if (bData.q !== undefined) {
                    state.eq[b.key].q = bData.q;
                    commands.push({ type: prefix + 'EQ/kEQ' + b.label + 'Q', channel: targetCh, value: bData.q });
                }
                if (b.key === 'low' && bData.hpfOn !== undefined) {
                    state.eq.low.hpfOn = bData.hpfOn;
                    commands.push({ type: prefix + 'EQ/kEQHPFOn', channel: targetCh, value: bData.hpfOn ? 1 : 0 });
                }
                if (b.key === 'high' && bData.lpfOn !== undefined) {
                    state.eq.high.lpfOn = bData.lpfOn;
                    commands.push({ type: prefix + 'EQ/kEQLPFOn', channel: targetCh, value: bData.lpfOn ? 1 : 0 });
                }
            });
        }

        if (data.mode !== undefined) {
            if (!state.eq) state.eq = {};
            state.eq.mode = data.mode;
            commands.push({ type: prefix + 'EQ/kEQMode', channel: targetCh, value: data.mode });
        }
        if (data.on !== undefined) {
            if (!state.eq) state.eq = {};
            state.eq.on = !!data.on;
            commands.push({ type: prefix + 'EQ/kEQOn', channel: targetCh, value: data.on ? 1 : 0 });
        }
        if (data.att !== undefined) {
            state.att = data.att;
            commands.push({ type: prefix + 'Attenuator/kAtt', channel: targetCh, value: data.att });
        }
        if (data.phase !== undefined && targetCh >= 0 && targetCh <= 31) {
            state.phase = !!data.phase;
            commands.push({ type: 'kInputPhase/kPhase', channel: targetCh, value: data.phase ? 1 : 0 });
        }

        dispatchThrottledCommands(commands, function() {
            syncChannelUIAfterPaste(targetCh, 'eq');
            if (typeof OverlayInfo !== 'undefined') {
                OverlayInfo.show('success', CLIPBOARD_MESSAGES.pasted('EQ DE ' + targetName));
            }
        }, 20);
    });
}

function executePasteFullChannel(targetChOrId) {
    var targetCh = normalizeChannelId(targetChOrId);
    if (targetCh === null || !supportsFullChannelCopy(targetCh)) return;
    var sourceName = window.contextClipboard.sourceName;
    var targetName = getChannelDisplayName(targetCh);

    var modalApi = window.ConfirmModal;
    if (!modalApi || typeof modalApi.show !== 'function') return;

    modalApi.show({
        title: 'Colar Canal Inteiro',
        message: 'Deseja colar <b>TODOS OS PARÂMETROS</b> de <b>' + escapeHtml(sourceName) + '</b> em <b>' + escapeHtml(targetName) + '</b>?<br><br><small style="color:#aaa;">Fader, Pan, EQ, Dinâmica, Envios AUX e Routing serão sobrescritos.</small>',
        type: 'primary',
        confirmText: 'SIM, COLAR TUDO',
        cancelText: 'CANCELAR'
    }).then(function(confirmed) {
        if (!confirmed) return;

        var data = window.contextClipboard.data;
        var state = getChannelStateById(targetCh);
        if (!state) return;
        var prefix = typeof window.getChannelParamPrefix === 'function' ? window.getChannelParamPrefix(targetCh) : 'kInput';
        var commands = [];

        // Strip
        if (data.value !== undefined) {
            state.value = data.value;
            commands.push({ type: prefix + 'Fader/kFader', channel: targetCh, value: data.value });
        }
        if (data.pan !== undefined) {
            state.pan = data.pan;
            commands.push({ type: 'kPan', channel: targetCh, value: data.pan });
        }
        if (data.att !== undefined) {
            state.att = data.att;
            commands.push({ type: prefix + 'Attenuator/kAtt', channel: targetCh, value: data.att });
        }
        if (data.phase !== undefined && targetCh >= 0 && targetCh <= 31) {
            state.phase = !!data.phase;
            commands.push({ type: 'kInputPhase/kPhase', channel: targetCh, value: data.phase ? 1 : 0 });
        }

        // Patch
        if (data.patch !== null && data.patch !== undefined) {
            state.patch = data.patch;
            commands.push({ type: 'kChannelInput/kChannelIn', channel: targetCh, value: data.patch });
            if (window.PatchRegistry && typeof window.PatchRegistry.setInputPatch === 'function') {
                var logicCh = (targetCh >= 60 && targetCh <= 67) ? (32 + (targetCh - 60)) : targetCh;
                window.PatchRegistry.setInputPatch(logicCh, data.patch);
            }
        }

        // Stereo
        if (data.stereo !== undefined) {
            state.stereo = !!data.stereo;
            commands.push({ type: prefix + 'Bus/kStereo', channel: targetCh, value: data.stereo ? 1 : 0 });
        }

        // Buses
        if (data.buses) {
            state.buses = [...data.buses];
            for (var i = 0; i < 8; i++) {
                commands.push({ type: prefix + 'Bus/kBus' + (i + 1), channel: targetCh, value: data.buses[i] ? 1 : 0 });
            }
        }

        // AUX
        if (data.auxSends) {
            data.auxSends.forEach(function(s) {
                state['aux' + s.aux] = s.level;
                state['aux' + s.aux + 'On'] = s.on;
                state['aux' + s.aux + 'Pre'] = s.pre;
                commands.push({ type: prefix + 'AUX/kAUX' + s.aux + 'Level', channel: targetCh, value: s.level });
                commands.push({ type: prefix + 'AUX/kAUX' + s.aux + 'On', channel: targetCh, value: s.on ? 1 : 0 });
                commands.push({ type: prefix + 'AUX/kAUX' + s.aux + 'Pre', channel: targetCh, value: s.pre ? 1 : 0 });
            });
        }

        // Insert (apenas canais de entrada 0..31)
        if (targetCh <= 31 && data.insert) {
            if (!state.insert) state.insert = {};
            state.insert.on = !!data.insert.on;
            state.insert.position = data.insert.position || 0;
            state.insert.patch_in = data.insert.patch_in || 0;
            commands.push({ type: 'kInputInsert/kInsertOn', channel: targetCh, value: data.insert.on ? 1 : 0 });
            commands.push({ type: 'kInputInsert/kInsertLocInsert', channel: targetCh, value: data.insert.position || 0 });
            commands.push({ type: 'kChannelInsertIn/kInsertIn', channel: targetCh, value: data.insert.patch_in || 0 });
        }

        // Gate (apenas canais de entrada 0..31)
        if (targetCh <= 31 && data.gate) {
            state.gate = JSON.parse(JSON.stringify(data.gate));
            commands.push({ type: 'kInputGate/kGateOn', channel: targetCh, value: data.gate.on ? 1 : 0 });
            commands.push({ type: 'kInputGate/kGateThreshold', channel: targetCh, value: data.gate.thresh });
            commands.push({ type: 'kInputGate/kGateRange', channel: targetCh, value: data.gate.range });
            commands.push({ type: 'kInputGate/kGateAttack', channel: targetCh, value: data.gate.attack });
            commands.push({ type: 'kInputGate/kGateHold', channel: targetCh, value: data.gate.hold });
            commands.push({ type: 'kInputGate/kGateDecay', channel: targetCh, value: data.gate.decay });
        }

        // Compressor
        if (data.comp) {
            state.comp = JSON.parse(JSON.stringify(data.comp));
            commands.push({ type: prefix + 'Comp/kCompOn', channel: targetCh, value: data.comp.on ? 1 : 0 });
            commands.push({ type: prefix + 'Comp/kCompThreshold', channel: targetCh, value: data.comp.thresh });
            commands.push({ type: prefix + 'Comp/kCompRatio', channel: targetCh, value: data.comp.ratio });
            commands.push({ type: prefix + 'Comp/kCompAttack', channel: targetCh, value: data.comp.attack });
            commands.push({ type: prefix + 'Comp/kCompRelease', channel: targetCh, value: data.comp.release });
            commands.push({ type: prefix + 'Comp/kCompGain', channel: targetCh, value: data.comp.gain });
            commands.push({ type: prefix + 'Comp/kCompKnee', channel: targetCh, value: data.comp.knee });
        }

        // EQ
        if (data.eq) {
            state.eq = JSON.parse(JSON.stringify(data.eq));
            var bMap = [{ key: 'low', label: 'Low' }, { key: 'lowmid', label: 'LowMid' }, { key: 'himid', label: 'HiMid' }, { key: 'high', label: 'Hi' }];
            bMap.forEach(function(b) {
                var bData = data.eq[b.key];
                if (!bData) return;
                if (bData.f !== undefined) commands.push({ type: prefix + 'EQ/kEQ' + b.label + 'F', channel: targetCh, value: bData.f });
                if (bData.g !== undefined) commands.push({ type: prefix + 'EQ/kEQ' + b.label + 'G', channel: targetCh, value: bData.g });
                if (bData.q !== undefined) commands.push({ type: prefix + 'EQ/kEQ' + b.label + 'Q', channel: targetCh, value: bData.q });
                if (b.key === 'low' && bData.hpfOn !== undefined) commands.push({ type: prefix + 'EQ/kEQHPFOn', channel: targetCh, value: bData.hpfOn ? 1 : 0 });
                if (b.key === 'high' && bData.lpfOn !== undefined) commands.push({ type: prefix + 'EQ/kEQLPFOn', channel: targetCh, value: bData.lpfOn ? 1 : 0 });
            });
            if (data.eq.mode !== undefined) commands.push({ type: prefix + 'EQ/kEQMode', channel: targetCh, value: data.eq.mode });
            if (data.eq.on !== undefined) commands.push({ type: prefix + 'EQ/kEQOn', channel: targetCh, value: data.eq.on ? 1 : 0 });
        }

        dispatchThrottledCommands(commands, function() {
            syncChannelUIAfterPaste(targetCh, 'full_channel');
            if (typeof OverlayInfo !== 'undefined') {
                OverlayInfo.show('success', CLIPBOARD_MESSAGES.pasted('CANAL ' + targetName));
            }
        }, 20);
    });
}

function pasteToChannel(targetChOrId) {
    var targetCh = normalizeChannelId(targetChOrId);
    if (targetCh === null) return false;

    if (window.ChannelLock && typeof window.ChannelLock.isLocked === 'function' && window.ChannelLock.isLocked(targetCh)) {
        if (typeof OverlayInfo !== 'undefined') {
            OverlayInfo.show('error', CLIPBOARD_MESSAGES.error('DESTRAVE O CANAL ANTES DE COLAR!'));
        }
        return false;
    }

    var clip = window.contextClipboard;
    if (!clip || !clip.data) {
        if (typeof OverlayInfo !== 'undefined') {
            OverlayInfo.show('info', CLIPBOARD_MESSAGES.empty());
        }
        return false;
    }

    if (!canPasteToChannel(targetCh) || typeof clip.pasteHandler !== 'function') {
        if (typeof OverlayInfo !== 'undefined') {
            OverlayInfo.show('error', CLIPBOARD_MESSAGES.error('INCOMPATIVEL COM ESTE CANAL'));
        }
        return false;
    }

    clip.pasteHandler(targetCh);
    return true;
}

window.pasteClipboard = function(ch) {
    return pasteToChannel(ch);
};

window.CopyPaste = {
    normalizeChannelId: normalizeChannelId,
    supportsEQCopy: supportsEQCopy,
    supportsFullChannelCopy: supportsFullChannelCopy,
    getChannelDisplayName: getChannelDisplayName,
    getChannelClipboardInfo: getChannelClipboardInfo,
    canPasteToChannel: canPasteToChannel,
    openChannelCopyOptions: openChannelCopyOptions,
    copyEQOnly: window.executeCopyEQOnly,
    copyFullChannel: window.executeCopyFullChannel,
    pasteToChannel: pasteToChannel,
    updateUIState: window.updateCopyPasteUIState
};
