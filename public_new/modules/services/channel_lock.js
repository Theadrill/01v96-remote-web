/**
 * MÓDULO: Sistema de Lock Manual e Sincronizado de Canais
 * public_new/modules/services/channel_lock.js
 *
 * Responsabilidade única:
 * - Mapear identificadores de canal <-> lockId ('CH1'..'CH32', 'MIX1'..'MIX8', 'BUS1'..'BUS8', 'MASTER').
 * - Confirmar e emitir solicitação de trava/destrava via Socket.io.
 * - Sincronizar o estado visual de travamento nos strips da tela principal e de saídas.
 */

(function () {
    'use strict';

    function escapeHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function getLockIdForDataCh(dataCh) {
        if (dataCh === null || dataCh === undefined) return null;
        if (typeof dataCh === 'string') {
            const trimmed = dataCh.trim();
            if (!trimmed) return null;
            const upper = trimmed.toUpperCase();
            if (upper === 'MASTER' || upper === '52' || upper === "'MASTER'") return 'MASTER';
            if (/^CH([1-9]|[12]\d|3[0-2])$/.test(upper)) return upper;
            if (/^MIX[1-8]$/.test(upper)) return upper;
            if (/^BUS[1-8]$/.test(upper)) return upper;
            const lower = trimmed.toLowerCase();
            if (/^m[0-7]$/.test(lower)) return 'MIX' + (parseInt(lower.substring(1), 10) + 1);
            if (/^b[0-7]$/.test(lower)) return 'BUS' + (parseInt(lower.substring(1), 10) + 1);
            if (/^st[0-3]$/.test(lower)) return null;
        }
        if (dataCh === 'master' || dataCh === '52' || dataCh === 52) return 'MASTER';
        const val = parseInt(dataCh, 10);
        if (isNaN(val)) return null;
        if (val >= 0 && val <= 31) return 'CH' + (val + 1);
        if (val >= 36 && val <= 43) return 'MIX' + (val - 35);
        if (val >= 44 && val <= 51) return 'BUS' + (val - 43);
        return null;
    }

    window.getChannelLockId = getLockIdForDataCh;

    function getChannelIdFromLockId(lockId) {
        if (lockId === null || lockId === undefined) return null;
        if (typeof lockId === 'number' && !isNaN(lockId)) return lockId;
        if (typeof lockId === 'string') {
            const trimmed = lockId.trim();
            if (!trimmed) return null;
            const lower = trimmed.toLowerCase();
            if (lower === 'master' || lower === "'master'") return 52;
            if (/^m[0-7]$/.test(lower)) return 36 + parseInt(lower.substring(1), 10);
            if (/^b[0-7]$/.test(lower)) return 44 + parseInt(lower.substring(1), 10);
            if (/^st[0-3]$/.test(lower)) return 60 + (parseInt(lower.substring(2), 10) * 2);

            const upper = trimmed.toUpperCase();
            if (upper === 'MASTER') return 52;
            if (upper.startsWith('CH')) {
                const n = parseInt(upper.substring(2), 10);
                return (!isNaN(n) && n >= 1 && n <= 32) ? n - 1 : null;
            }
            if (upper.startsWith('MIX')) {
                const n = parseInt(upper.substring(3), 10);
                return (!isNaN(n) && n >= 1 && n <= 8) ? 35 + n : null;
            }
            if (upper.startsWith('BUS')) {
                const n = parseInt(upper.substring(3), 10);
                return (!isNaN(n) && n >= 1 && n <= 8) ? 43 + n : null;
            }
            const parsed = parseInt(trimmed, 10);
            if (!isNaN(parsed)) return parsed;
        }
        return null;
    }

    function normalizeCompact(text) {
        return String(text || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    }

    function getBaseLabelForChannelId(chId) {
        if (chId === null || chId === undefined) return '';
        const state = typeof getChannelStateById === 'function' ? getChannelStateById(chId) : null;
        if (chId >= 0 && chId <= 31) {
            if (state && state.paired && chId % 2 === 0) {
                return 'CH ' + (chId + 1) + ' + ' + (chId + 2);
            }
            return 'CH ' + (chId + 1);
        }
        if (chId >= 36 && chId <= 43) {
            const mIdx = chId - 36;
            if (state && state.paired && mIdx % 2 === 0) {
                return 'MIX ' + (mIdx + 1) + ' + ' + (mIdx + 2);
            }
            return 'MIX ' + (mIdx + 1);
        }
        if (chId >= 44 && chId <= 51) {
            const bIdx = chId - 44;
            if (state && state.paired && bIdx % 2 === 0) {
                return 'BUS ' + (bIdx + 1) + ' + ' + (bIdx + 2);
            }
            return 'BUS ' + (bIdx + 1);
        }
        if (chId === 52) return 'MASTER';
        if (chId >= 60 && chId <= 67) {
            return 'ST IN ' + (Math.floor((chId - 60) / 2) + 1);
        }
        return 'CH ' + chId;
    }

    function resolveChannelDisplay(chOrLockId) {
        const chId = getChannelIdFromLockId(chOrLockId);
        const lockId = getLockIdForDataCh(chOrLockId) || (chId !== null ? getLockIdForDataCh(chId) : null);
        if (chId === null && !lockId) return null;

        const baseLabel = chId !== null ? getBaseLabelForChannelId(chId) : lockId;
        const state = (chId !== null && typeof getChannelStateById === 'function') ? getChannelStateById(chId) : null;

        let rawName = '';
        let hasResolvedEntry = false;
        if (chId !== null && window.resolvedNames && window.resolvedNames[chId] && typeof window.resolvedNames[chId].name === 'string') {
            rawName = window.resolvedNames[chId].name;
            hasResolvedEntry = true;
        } else if (state && typeof state.name === 'string' && state.name) {
            rawName = state.name;
        } else if (chId !== null && window.ChannelStrip && typeof window.ChannelStrip.resolveName === 'function') {
            rawName = window.ChannelStrip.resolveName(chId);
        }

        const cleanName = String(rawName || '').trim().toUpperCase();
        const compactBase = normalizeCompact(baseLabel);
        const compactName = normalizeCompact(cleanName);
        const isGenericMasterDefault = (chId === 52 && !hasResolvedEntry && cleanName === 'ST');
        const customName = (cleanName && compactName !== compactBase && !isGenericMasterDefault) ? cleanName : '';

        const isLocked = !!(lockId && Array.isArray(window.lockedChannels) && window.lockedChannels.includes(lockId));

        return {
            chId: chId,
            lockId: lockId,
            baseLabel: baseLabel,
            customName: customName,
            displayName: customName ? (baseLabel + ' — ' + customName) : baseLabel,
            isLocked: isLocked
        };
    }

    // ── Confirmação explícita de trava/destrava ─────────────────
    window.confirmToggleChannelLock = function (chOrLockId) {
        const info = resolveChannelDisplay(chOrLockId);
        if (!info || !info.lockId) return;

        const safeName = escapeHtml(info.displayName);
        const config = info.isLocked ? {
            title: `DESTRAVAR CANAL ${info.baseLabel}`,
            message: `Deseja <strong>DESTRAVAR</strong> o canal <strong>${safeName}</strong> no aplicativo?`,
            type: 'info',
            confirmText: 'SIM, DESTRAVAR',
            cancelText: 'CANCELAR'
        } : {
            title: `TRAVAR CANAL ${info.baseLabel}`,
            message: `Deseja <strong>TRAVAR</strong> o canal <strong>${safeName}</strong> para evitar cliques ou movimentos por engano na tela?<div class="lock-modal-notice">⚠️ <strong>Atenção:</strong> Esta trava protege apenas o aplicativo (a mesa física continua liberada e funcionando normalmente).</div>`,
            type: 'warning',
            confirmText: 'SIM, TRAVAR',
            cancelText: 'CANCELAR'
        };

        const modalApi = window.ConfirmModal;
        if (modalApi && typeof modalApi.show === 'function') {
            modalApi.show(config).then(function (ok) {
                if (ok && typeof socket !== 'undefined' && socket.emit) {
                    socket.emit('toggle_channel_lock', { channel: info.lockId });
                }
            });
        }
    };

    // ── Delegação de compatibilidade para modal unificado ───────
    window.openChannelActionsModal = function (target, options) {
        if (window.ChannelActionsModal && typeof window.ChannelActionsModal.open === 'function') {
            return window.ChannelActionsModal.open(target, options);
        }
        const lockId = getLockIdForDataCh(target);
        if (lockId) {
            window.confirmToggleChannelLock(lockId);
        }
        return undefined;
    };

    // ── Objeto ChannelLock Global para Integração Modular ──────
    window.ChannelLock = {
        isLocked: function (chOrLockId) {
            const lockId = getLockIdForDataCh(chOrLockId);
            return !!(lockId && Array.isArray(window.lockedChannels) && window.lockedChannels.includes(lockId));
        },
        canLock: function (chOrLockId) {
            return getLockIdForDataCh(chOrLockId) !== null;
        },
        toggleLock: function (chOrLockId) {
            window.confirmToggleChannelLock(chOrLockId);
        },
        confirmToggle: function (chOrLockId) {
            window.confirmToggleChannelLock(chOrLockId);
        },
        getLockId: getLockIdForDataCh,
        getChannelId: getChannelIdFromLockId,
        resolveChannelDisplay: resolveChannelDisplay,
        openActionsModal: function (target, options) {
            return window.openChannelActionsModal(target, options);
        }
    };

    // ── Renderização do overlay ────────────────────────────────
    window.updateLockedChannelsUI = function () {
        const lockedList = Array.isArray(window.lockedChannels) ? window.lockedChannels : [];

        // 1. Atualiza MainView (CH 1-32 + STEREO Master)
        if (typeof MainView !== 'undefined' && typeof MainView.updateLock === 'function') {
            for (let i = 0; i < 32; i++) {
                const isLocked = lockedList.includes('CH' + (i + 1));
                MainView.updateLock(i, isLocked);
            }
            MainView.updateLock('master', lockedList.includes('MASTER'));
        }

        // 2. Atualiza OutsView (MIX 1-8, BUS 1-8 e MASTER)
        if (typeof OutsView !== 'undefined' && typeof OutsView.getStrip === 'function') {
            for (let m = 1; m <= 8; m++) {
                const gId = 35 + m;
                const isLocked = lockedList.includes('MIX' + m);
                const strip = OutsView.getStrip(gId);
                if (strip && strip.setLockState) strip.setLockState(isLocked);
            }
            for (let b = 1; b <= 8; b++) {
                const gId = 43 + b;
                const isLocked = lockedList.includes('BUS' + b);
                const strip = OutsView.getStrip(gId);
                if (strip && strip.setLockState) strip.setLockState(isLocked);
            }
            const masterStrip = OutsView.getStrip('master') || OutsView.getStrip(52);
            if (masterStrip && masterStrip.setLockState) {
                masterStrip.setLockState(lockedList.includes('MASTER'));
            }
        }

        // 3. Atualiza wrappers DOM
        const cards = document.querySelectorAll('.channel-strip-wrapper, .fader-card, .fader-card-desktop');
        cards.forEach(card => {
            if (card.closest('.aux-sends-area, #miniFaderContext')) {
                card.classList.remove('is-locked', 'channel-locked');
                return;
            }
            const cardType = card.getAttribute('data-type') || '';
            if (cardType.startsWith('macro')) return;
            const actionCh = card.getAttribute('data-action-ch');
            const dataCh = (actionCh !== null && actionCh !== '') ? actionCh : card.getAttribute('data-ch');
            if (!dataCh) return;
            const lockId = getLockIdForDataCh(dataCh);
            const isLocked = !!(lockId && lockedList.includes(lockId));
            card.classList.toggle('is-locked', isLocked);
            card.classList.toggle('channel-locked', isLocked);
        });
    };

    // ── Init ───────────────────────────────────────────────────
    const originalInitUI = window.initUI;
    window.initUI = function () {
        if (typeof originalInitUI === 'function') {
            originalInitUI.apply(this, arguments);
        }
        window.updateLockedChannelsUI();
    };
})();
