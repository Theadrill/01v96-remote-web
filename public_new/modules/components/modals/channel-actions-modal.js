/**
 * ChannelActionsModal — Modal Unificado de Operações do Canal Selecionado
 * public_new/modules/components/modals/channel-actions-modal.js
 *
 * Responsabilidade única:
 * - Resolver o contexto e capacidades do canal selecionado (trava, nome, cópia/cola).
 * - Compor e exibir o modal unificado usando ConfirmModal + tokens do tema YAML.
 * - Orquestrar delegações para ChannelLock, openNameEditor e CopyPaste.
 */

var ChannelActionsModal = (function () {
    'use strict';

    function escapeHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function fallbackNormalizeChannelId(target) {
        if (target === null || target === undefined) return null;
        if (typeof target === 'number') return !isNaN(target) ? target : null;
        if (typeof target === 'string') {
            var trimmed = target.trim();
            if (!trimmed) return null;
            if (trimmed.toLowerCase() === 'master') return 52;
            var parsed = parseInt(trimmed, 10);
            return !isNaN(parsed) ? parsed : null;
        }
        return null;
    }

    function resolveChannelContext(target, options) {
        var opts = options || {};
        var chId = null;

        if (window.CopyPaste && typeof window.CopyPaste.normalizeChannelId === 'function') {
            chId = window.CopyPaste.normalizeChannelId(target);
        } else if (window.ChannelLock && typeof window.ChannelLock.getChannelId === 'function') {
            chId = window.ChannelLock.getChannelId(target);
        } else {
            chId = fallbackNormalizeChannelId(target);
        }

        if (chId === null || chId === undefined) return null;

        var displayInfo = (window.ChannelLock && typeof window.ChannelLock.resolveChannelDisplay === 'function')
            ? window.ChannelLock.resolveChannelDisplay(chId)
            : null;

        var lockId = displayInfo
            ? displayInfo.lockId
            : (window.ChannelLock && typeof window.ChannelLock.getLockId === 'function' ? window.ChannelLock.getLockId(chId) : null);

        var baseLabel = displayInfo && displayInfo.baseLabel
            ? displayInfo.baseLabel
            : (chId === 52 ? 'MASTER' : ('CH ' + (chId + 1)));

        var customName = displayInfo ? displayInfo.customName : '';
        var displayName = displayInfo ? displayInfo.displayName : baseLabel;

        var isLocked = displayInfo
            ? !!displayInfo.isLocked
            : !!(window.ChannelLock && typeof window.ChannelLock.isLocked === 'function' && window.ChannelLock.isLocked(chId));

        var canLock = !!(window.ChannelLock && typeof window.ChannelLock.canLock === 'function'
            ? window.ChannelLock.canLock(chId)
            : lockId);

        var inChannelConfig;
        if (opts.context === 'config') {
            inChannelConfig = true;
        } else if (opts.context === 'main' || opts.context === 'outs') {
            inChannelConfig = false;
        } else {
            inChannelConfig = (typeof activeConfigChannel !== 'undefined' && activeConfigChannel !== null);
        }

        var canCopy = !!(window.CopyPaste && typeof window.CopyPaste.supportsEQCopy === 'function'
            ? window.CopyPaste.supportsEQCopy(chId)
            : true);

        var clipboardInfo = (window.CopyPaste && typeof window.CopyPaste.getChannelClipboardInfo === 'function')
            ? window.CopyPaste.getChannelClipboardInfo()
            : null;

        var canPaste = !!(clipboardInfo && window.CopyPaste && typeof window.CopyPaste.canPasteToChannel === 'function' &&
            window.CopyPaste.canPasteToChannel(chId));

        return {
            chId: chId,
            lockId: lockId,
            baseLabel: baseLabel,
            customName: customName,
            displayName: displayName,
            inChannelConfig: inChannelConfig,
            canLock: canLock,
            isLocked: isLocked,
            canCopy: canCopy,
            canPaste: canPaste,
            clipboardInfo: clipboardInfo
        };
    }

    function buildModalConfig(ctx) {
        if (!ctx) return null;

        if (ctx.inChannelConfig) {
            return {
                title: 'RENOMEAR — ' + ctx.baseLabel,
                message: 'Deseja editar o nome de <strong>' + escapeHtml(ctx.displayName) + '</strong>?',
                type: 'info',
                buttons: [
                    { label: 'RENOMEAR CANAL', type: 'primary', action: 'rename' },
                    { label: 'CANCELAR', type: 'secondary', action: 'cancel' }
                ]
            };
        }

        var message = 'Canal selecionado: <strong>' + escapeHtml(ctx.displayName) + '</strong>';
        if (ctx.isLocked) {
            message += '<div class="channel-actions-status-badge">🔒 CANAL TRAVADO NO APLICATIVO</div>';
        }

        var buttons = [];

        if (ctx.canLock) {
            buttons.push({
                label: ctx.isLocked ? 'DESTRAVAR CANAL' : 'TRAVAR CANAL',
                type: ctx.isLocked ? 'info' : 'warning',
                action: 'toggle_lock'
            });
        }

        buttons.push({
            label: 'RENOMEAR CANAL',
            type: 'primary',
            action: 'rename'
        });

        if (ctx.canCopy) {
            buttons.push({
                label: 'COPIAR CANAL',
                type: 'info',
                action: 'copy'
            });

            if (ctx.isLocked) {
                buttons.push({
                    label: 'COLAR CANAL',
                    subtitle: 'DESTRAVE PARA COLAR',
                    type: 'accent',
                    action: 'paste',
                    disabled: true
                });
            } else if (ctx.canPaste && ctx.clipboardInfo) {
                var pastePrefix = ctx.clipboardInfo.type === 'eq' ? 'EQ DE ' : 'TUDO DE ';
                buttons.push({
                    label: 'COLAR CANAL',
                    subtitle: pastePrefix + ctx.clipboardInfo.sourceName,
                    type: 'accent',
                    action: 'paste',
                    disabled: false
                });
            } else {
                buttons.push({
                    label: 'COLAR CANAL',
                    subtitle: ctx.clipboardInfo ? 'INCOMPATÍVEL COM ESTE CANAL' : 'MEMÓRIA VAZIA',
                    type: 'accent',
                    action: 'paste',
                    disabled: true
                });
            }
        }

        buttons.push({
            label: 'CANCELAR',
            type: 'secondary',
            action: 'cancel'
        });

        return {
            title: 'OPERAÇÕES — ' + ctx.baseLabel,
            message: message,
            type: ctx.isLocked ? 'warning' : 'info',
            modalClass: 'confirm-modal-content--actions',
            buttons: buttons
        };
    }

    function open(target, options) {
        if (typeof musicianMode !== 'undefined' && musicianMode) return undefined;

        var ctx = resolveChannelContext(target, options);
        if (!ctx) return undefined;

        var modalConfig = buildModalConfig(ctx);
        var modalApi = window.ConfirmModal;
        if (!modalConfig || !modalApi || typeof modalApi.show !== 'function') return undefined;

        return modalApi.show(modalConfig).then(function (action) {
            if (action === 'toggle_lock') {
                if (window.ChannelLock && typeof window.ChannelLock.toggleLock === 'function') {
                    window.ChannelLock.toggleLock(ctx.chId);
                } else if (typeof window.confirmToggleChannelLock === 'function') {
                    window.confirmToggleChannelLock(ctx.lockId || ctx.chId);
                }
            } else if (action === 'rename') {
                if (typeof window.openNameEditor === 'function') {
                    window.openNameEditor(ctx.chId);
                }
            } else if (action === 'copy') {
                if (window.CopyPaste && typeof window.CopyPaste.openChannelCopyOptions === 'function') {
                    window.CopyPaste.openChannelCopyOptions(ctx.chId);
                } else if (typeof window.copyEQ === 'function') {
                    window.copyEQ(ctx.chId);
                }
            } else if (action === 'paste') {
                if (window.CopyPaste && typeof window.CopyPaste.pasteToChannel === 'function') {
                    window.CopyPaste.pasteToChannel(ctx.chId);
                } else if (typeof window.pasteClipboard === 'function') {
                    window.pasteClipboard(ctx.chId);
                }
            }
            return action;
        });
    }

    return {
        open: open,
        resolveChannelContext: resolveChannelContext,
        buildModalConfig: buildModalConfig
    };
})();

if (typeof window !== 'undefined') {
    window.ChannelActionsModal = ChannelActionsModal;
}
