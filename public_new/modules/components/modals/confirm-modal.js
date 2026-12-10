// ConfirmModal — Componente reutilizável de modal de confirmação
// Uso: ConfirmModal.show({ title, message, type }) → Promise<boolean>
// Uso com input: ConfirmModal.show({ ..., input: { label, maxLength } }) → Promise<{ confirmed, value }>

var ConfirmModal = (function () {
    'use strict';

    var _root = null;
    var _content = null;
    var _iconEl = null;
    var _headerEl = null;
    var _bodyEl = null;
    var _footerEl = null;
    var _resolve = null;
    var _isOpen = false;
    var _hasInput = false;
    var _customResult = null;
    var _closeTimer = null;
    var _inputId = 'confirm-modal-input-' + Date.now();
    var _openedAt = 0;

    // ─── DOM helpers ────────────────────────────────────────────

    function _el(tag, attrs) {
        var e = document.createElement(tag);
        if (attrs) {
            Object.keys(attrs).forEach(function (k) {
                if (k === 'className') {
                    e.className = attrs[k];
                } else if (k === 'textContent') {
                    e.textContent = attrs[k];
                } else {
                    e.setAttribute(k, attrs[k]);
                }
            });
        }
        return e;
    }

    // ─── Criar estrutura DOM ────────────────────────────────────

    function _buildDOM() {
        if (_root) return;

        _root = _el('div', { className: 'confirm-modal-overlay', id: 'confirmModalOverlay' });
        _content = _el('div', { className: 'confirm-modal-content' });
        _iconEl = _el('div', { className: 'confirm-modal-icon' });
        _headerEl = _el('div', { className: 'confirm-modal-header' });
        _bodyEl = _el('div', { className: 'confirm-modal-body' });
        _footerEl = _el('div', { className: 'confirm-modal-footer' });

        _content.appendChild(_iconEl);
        _content.appendChild(_headerEl);
        _content.appendChild(_bodyEl);
        _content.appendChild(_footerEl);
        _root.appendChild(_content);
        document.body.appendChild(_root);

        // Fechar com clique no overlay (com debounce de 350ms após abertura para evitar ghost clicks)
        _root.addEventListener('click', function (e) {
            if (e.target === _root && (Date.now() - _openedAt > 350)) {
                _close(false);
            }
        });

        // Fechar com ESC
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && _isOpen) {
                _close(false);
            }
        });
    }

    // ─── Fechar modal ───────────────────────────────────────────

    function _close(result) {
        if (!_isOpen) return;
        _isOpen = false;
        _root.classList.remove('confirm-modal-visible');

        if (_closeTimer) {
            clearTimeout(_closeTimer);
        }

        _closeTimer = setTimeout(function () {
            _closeTimer = null;
            _root.style.display = 'none';

            var resolver = _resolve;
            var hadInput = _hasInput;
            var customRes = _customResult;

            _resolve = null;
            _hasInput = false;
            _customResult = null;

            if (resolver) {
                if (customRes !== null) {
                    // Botões customizados: retorna o action
                    resolver(customRes);
                } else if (hadInput) {
                    // Com input: retorna { confirmed, value }
                    var input = document.getElementById(_inputId);
                    var value = input ? input.value : '';
                    resolver({ confirmed: !!result, value: value });
                } else {
                    // Padrão: retorna boolean
                    resolver(result);
                }
            }
        }, 200);
    }

    // ─── Mapear tipo para ícone FA ──────────────────────────────

    function _typeIcon(type, icon) {
        if (icon) return icon;

        switch (type) {
            case 'danger':  return '<i class="fas fa-exclamation-triangle"></i>';
            case 'warning': return '<i class="fas fa-exclamation-circle"></i>';
            case 'info':    return '<i class="fas fa-info-circle"></i>';
            case 'primary': return '<i class="fas fa-check-circle"></i>';
            default:        return '<i class="fas fa-question-circle"></i>';
        }
    }

    // ─── Abrir modal ────────────────────────────────────────────

    function _show(options) {
        _buildDOM();

        if (_closeTimer) {
            clearTimeout(_closeTimer);
            _closeTimer = null;
        }

        // Fechar modal anterior se aberto
        if (_isOpen) {
            _isOpen = false;
            _root.style.display = 'none';
            _root.classList.remove('confirm-modal-visible');
            if (_resolve) {
                var prevResolve = _resolve;
                _resolve = null;
                _hasInput = false;
                _customResult = null;
                prevResolve(false);
            }
        }

        var opts = options || {};
        var title    = opts.title    || 'Confirmação';
        var message  = opts.message  || '';
        var type     = opts.type     || 'info';
        var icon     = opts.icon     || null;
        var modalClass   = opts.modalClass   || '';
        var confirmText  = opts.confirmText  || 'CONFIRMAR';
        var cancelText   = opts.cancelText   || 'CANCELAR';
        var btnType      = opts.btnType      || type;
        var showCancel   = opts.showCancel !== false;
        var inputOpts    = opts.input || null;

        // Ícone
        _iconEl.innerHTML = _typeIcon(type, icon);
        _iconEl.className = 'confirm-modal-icon confirm-modal-icon--' + type;

        // Título
        _headerEl.textContent = title;

        // Variante de borda + classe opcional do modal
        _content.className = 'confirm-modal-content confirm-modal-content--' + type + (modalClass ? (' ' + modalClass) : '');

        // Body: mensagem + opcionalmente input + keyboard
        _bodyEl.innerHTML = '';
        _hasInput = false;

        if (message) {
            var msgEl = _el('div', { className: 'confirm-modal-message' });
            msgEl.innerHTML = message;
            _bodyEl.appendChild(msgEl);
        }

        if (inputOpts) {
            _hasInput = true;

            if (inputOpts.label) {
                var labelEl = _el('label', {
                    className: 'confirm-modal-input-label',
                    textContent: inputOpts.label
                });
                labelEl.setAttribute('for', _inputId);
                _bodyEl.appendChild(labelEl);
            }

            var inputEl = _el('input', {
                className: 'confirm-modal-input',
                id: _inputId,
                type: 'text'
            });
            if (inputOpts.maxLength) inputEl.setAttribute('maxlength', inputOpts.maxLength);
            if (inputOpts.placeholder) inputEl.setAttribute('placeholder', inputOpts.placeholder);
            if (inputOpts.defaultValue) inputEl.value = inputOpts.defaultValue;
            _bodyEl.appendChild(inputEl);

            // Virtual Keyboard
            if (typeof VirtualKeyboard !== 'undefined') {
                var keyboard = VirtualKeyboard.create(_inputId);
                _bodyEl.appendChild(keyboard);
            }

            // Focar no input após render
            requestAnimationFrame(function () {
                inputEl.focus();
                inputEl.select();
            });
        }

        // Botões
        _footerEl.innerHTML = '';
        _customResult = null;

        var customButtons = opts.buttons || null;

        if (customButtons && customButtons.length > 0) {
            // Botões customizados: cada um tem { label, subtitle, type, action, disabled }
            _footerEl.style.flexDirection = 'column';
            customButtons.forEach(function (btnDef) {
                var isDisabled = !!btnDef.disabled;
                var classes = ['confirm-modal-btn', 'confirm-modal-btn--' + (btnDef.type || 'info')];
                if (btnDef.subtitle) classes.push('confirm-modal-btn--with-sub');
                if (isDisabled) classes.push('confirm-modal-btn--disabled');

                var btn = _el('button', {
                    type: 'button',
                    className: classes.join(' ')
                });
                if (isDisabled) {
                    btn.disabled = true;
                }
                if (btnDef.subtitle) {
                    btn.appendChild(_el('span', {
                        className: 'confirm-modal-btn-title',
                        textContent: btnDef.label || 'OK'
                    }));
                    btn.appendChild(_el('span', {
                        className: 'confirm-modal-btn-sub',
                        textContent: btnDef.subtitle
                    }));
                } else {
                    btn.textContent = btnDef.label || 'OK';
                }
                btn.style.flex = 'none';
                btn.addEventListener('click', function () {
                    if (isDisabled) return;
                    _customResult = btnDef.action || btnDef.label || 'ok';
                    _close(true);
                });
                _footerEl.appendChild(btn);
            });
        } else {
            // Padrão: confirm + cancel
            _footerEl.style.flexDirection = '';

            var confirmBtn = _el('button', {
                className: 'confirm-modal-btn confirm-modal-btn--' + btnType,
                textContent: confirmText
            });
            confirmBtn.addEventListener('click', function () {
                _close(true);
            });
            _footerEl.appendChild(confirmBtn);

            if (showCancel) {
                var cancelBtn = _el('button', {
                    className: 'confirm-modal-btn confirm-modal-btn--secondary',
                    textContent: cancelText
                });
                cancelBtn.addEventListener('click', function () {
                    _close(false);
                });
                _footerEl.appendChild(cancelBtn);
            }
        }

        // Mostrar
        _openedAt = Date.now();
        _root.style.display = 'flex';
        _isOpen = true;
        requestAnimationFrame(function () {
            _root.classList.add('confirm-modal-visible');
        });

        return new Promise(function (resolve) {
            _resolve = resolve;
        });
    }

    function _alert(message, title, type) {
        return _show({
            title: title || 'AVISO',
            message: message || '',
            type: type || 'info',
            confirmText: 'OK',
            showCancel: false
        });
    }

    // ─── API pública ────────────────────────────────────────────

    return {
        show: _show,
        alert: _alert
    };
})();

if (typeof window !== 'undefined') {
    window.ConfirmModal = ConfirmModal;
}
