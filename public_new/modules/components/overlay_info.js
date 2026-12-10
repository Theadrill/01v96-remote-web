/**
 * MOD: OVERLAY INFO
 *
 * Componente reutilizável de balão de informação flutuante (topo da tela).
 * Toda a aparência vive em CSS (`styles/components/overlay_info.css`) e nos tokens
 * `overlay_info:` do tema YAML (variáveis `--overlay-info-*`). Este arquivo só decide
 * QUAL estado mostrar e controla classes — nenhuma cor/estilo inline.
 *
 * Duas camadas lógicas:
 *  - Status persistentes (ficam até serem removidos): 'reconnecting', 'sync'.
 *    Prioridade: reconnecting > sync > demais.
 *  - Toasts transitórios (somem sozinhos): success, error, warning, info, copied.
 *    Quando um toast expira, o status persistente de maior prioridade é restaurado.
 *
 * API (100% compatível com as chamadas antigas):
 *  show(type, message, options)   -> toast; 'sync'/'reconnecting' viram persistentes
 *  hide(expectedType?)            -> sem argumento: limpa toast + 'sync' (preserva 'reconnecting')
 *  showPersistent(key, type, msg) / hidePersistent(key) / hasPersistent(key)
 *  isActive() / getActiveType()
 */

const OverlayInfo = (() => {
    const TYPES = {
        sync: { icon: 'loader' },
        reconnecting: { icon: 'loader' },
        success: { icon: '&#10003;', autoHide: 3000 },
        error: { icon: '&#10007;', autoHide: 5000 },
        warning: { icon: '&#9888;', autoHide: 3500 },
        info: { icon: '&#8505;', autoHide: 3000 },
        copied: { icon: '&#128203;', autoHide: 2000 },
    };

    const PERSISTENT_TYPES = ['sync', 'reconnecting'];
    const PERSISTENT_PRIORITY = { reconnecting: 2, sync: 1 };
    const VARIANT_PREFIX = 'overlay-info--';

    const persistent = new Map(); // key -> { type, message }
    let toast = null;             // { type, message }
    let toastTimer = null;
    let activeType = null;        // tipo atualmente exibido

    function getOrCreateEl() {
        let el = document.getElementById('overlayInfo');
        if (!el) {
            el = document.createElement('div');
            el.id = 'overlayInfo';
            el.classList.add('overlay-info');
            el.setAttribute('role', 'status');
            el.setAttribute('aria-live', 'polite');
            document.body.appendChild(el);
        }
        return el;
    }

    function resolveType(type) {
        return TYPES[type] ? type : 'info';
    }

    function iconHtml(type) {
        const icon = TYPES[type].icon;
        if (icon === 'loader') return '<div class="overlay-loader"></div>';
        return '<span class="overlay-info__icon">' + icon + '</span>';
    }

    function topPersistent() {
        let best = null;
        persistent.forEach((entry) => {
            const prio = PERSISTENT_PRIORITY[entry.type] || 0;
            if (!best || prio > best.prio) best = { entry, prio };
        });
        return best ? best.entry : null;
    }

    function clearVariantClasses(el) {
        Array.from(el.classList).forEach((cls) => {
            if (cls.indexOf(VARIANT_PREFIX) === 0) el.classList.remove(cls);
        });
    }

    function render() {
        const current = toast || topPersistent();
        const el = document.getElementById('overlayInfo');

        if (!current) {
            activeType = null;
            if (el) {
                clearVariantClasses(el);
                el.classList.remove('overlay-info--visible');
            }
            return;
        }

        const target = getOrCreateEl();
        const type = resolveType(current.type);
        const changed = activeType !== type || target.dataset.message !== current.message;

        if (changed) {
            target.innerHTML = iconHtml(type) + '<span>' + current.message + '</span>';
            target.dataset.message = current.message;
        }
        clearVariantClasses(target);
        target.classList.add('overlay-info--visible', VARIANT_PREFIX + type);
        activeType = type;
    }

    function clearToast() {
        toast = null;
        if (toastTimer) {
            clearTimeout(toastTimer);
            toastTimer = null;
        }
    }

    function showPersistent(key, type, message) {
        const resolved = resolveType(type);
        const isNewKey = !persistent.has(key);
        persistent.set(key, { type: resolved, message: message });
        // Só interrompe um toast transitório em andamento se este status persistente
        // acabou de entrar pela primeira vez E é o de maior prioridade no momento.
        // Assim, se 'reconnecting' já estiver ativo e o usuário disparar um toast 'warning',
        // atualizações de texto de 'sync'/'reconnecting' em background não cortam o toast antes dos 3.5s.
        const top = topPersistent();
        if (isNewKey && top && top.type === resolved) {
            clearToast();
        }
        render();
    }

    function hidePersistent(key) {
        if (persistent.delete(key)) render();
    }

    function show(type, message, options) {
        const hasExplicitDuration = !!(options && options.duration);
        if (PERSISTENT_TYPES.indexOf(type) !== -1 && !hasExplicitDuration) {
            showPersistent(type, type, message);
            return;
        }

        const resolved = resolveType(type);
        clearToast();
        toast = { type: resolved, message: message };

        const delay = (options && options.duration) || TYPES[resolved].autoHide;
        if (delay) {
            toastTimer = setTimeout(() => {
                toastTimer = null;
                toast = null;
                render(); // restaura status persistente (ex.: reconnecting) se houver
            }, delay);
        }
        render();
    }

    function hide(expectedType) {
        if (expectedType) {
            if (toast && toast.type === expectedType) clearToast();
            persistent.forEach((entry, key) => {
                if (key === expectedType || entry.type === expectedType) persistent.delete(key);
            });
        } else {
            clearToast();
            persistent.delete('sync'); // 'reconnecting' só sai por hidePersistent('reconnecting')
        }
        render();
    }

    function isActive() {
        return activeType !== null;
    }

    function getActiveType() {
        return activeType;
    }

    function hasPersistent(key) {
        return persistent.has(key);
    }

    window.OverlayInfo = { show, hide, showPersistent, hidePersistent, hasPersistent, isActive, getActiveType };
    return window.OverlayInfo;
})();
