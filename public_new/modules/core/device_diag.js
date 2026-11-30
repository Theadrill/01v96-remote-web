// Painel de Diagnóstico de Dispositivo / Viewport (?diag=1)
// Ativo APENAS quando a URL contém ?diag=1. Zero impacto em uso normal.
(function () {
    'use strict';

    var params;
    try {
        params = new URLSearchParams(window.location.search);
    } catch (e) {
        return;
    }
    if (params.get('diag') !== '1') return;

    var highEntropy = null;
    var panelEl = null;
    var preEl = null;
    var copyBtnEl = null;

    function mq(query) {
        try {
            return !!(window.matchMedia && window.matchMedia(query).matches);
        } catch (e) {
            return null;
        }
    }

    function measureEl(selector) {
        var el = document.querySelector(selector);
        if (!el) return null;
        var rect = el.getBoundingClientRect();
        var cs = window.getComputedStyle(el);
        return {
            w: Math.round(rect.width * 10) / 10,
            h: Math.round(rect.height * 10) / 10,
            fontSize: cs.fontSize,
            fontWeight: cs.fontWeight,
            lineHeight: cs.lineHeight,
            padding: cs.padding
        };
    }

    function readGamepads() {
        try {
            if (!navigator.getGamepads) return [];
            var pads = navigator.getGamepads();
            var list = [];
            for (var i = 0; i < pads.length; i++) {
                if (pads[i]) {
                    list.push({
                        index: pads[i].index,
                        id: pads[i].id,
                        mapping: pads[i].mapping,
                        connected: pads[i].connected
                    });
                }
            }
            return list;
        } catch (e) {
            return [];
        }
    }

    function collectDiagnostics() {
        var vv = window.visualViewport;
        var uad = navigator.userAgentData;
        var bodyClasses = document.body ? Array.from(document.body.classList) : [];

        return {
            url: window.location.href,
            screen: {
                width: window.screen ? window.screen.width : null,
                height: window.screen ? window.screen.height : null,
                availWidth: window.screen ? window.screen.availWidth : null,
                availHeight: window.screen ? window.screen.availHeight : null,
                orientation: window.screen && window.screen.orientation ? window.screen.orientation.type : null
            },
            viewport: {
                innerWidth: window.innerWidth,
                innerHeight: window.innerHeight,
                outerWidth: window.outerWidth,
                outerHeight: window.outerHeight,
                devicePixelRatio: window.devicePixelRatio,
                visualViewport: vv ? {
                    width: Math.round(vv.width),
                    height: Math.round(vv.height),
                    scale: vv.scale
                } : null
            },
            input: {
                maxTouchPoints: navigator.maxTouchPoints,
                pointerCoarse: mq('(pointer: coarse)'),
                pointerFine: mq('(pointer: fine)'),
                anyPointerCoarse: mq('(any-pointer: coarse)'),
                anyPointerFine: mq('(any-pointer: fine)'),
                hoverHover: mq('(hover: hover)'),
                hoverNone: mq('(hover: none)'),
                anyHoverHover: mq('(any-hover: hover)'),
                anyHoverNone: mq('(any-hover: none)')
            },
            display: {
                landscape: mq('(orientation: landscape)'),
                portrait: mq('(orientation: portrait)'),
                fullscreen: mq('(display-mode: fullscreen)'),
                standalone: mq('(display-mode: standalone)')
            },
            identity: {
                userAgent: navigator.userAgent,
                platform: navigator.platform,
                uaData: uad ? {
                    mobile: uad.mobile,
                    platform: uad.platform,
                    brands: uad.brands
                } : null,
                uaDataHighEntropy: highEntropy
            },
            gamepads: readGamepads(),
            appLayout: {
                layoutMode: (function () {
                    try { return localStorage.getItem('mixer_layout') || 'mobile(default)'; } catch (e) { return null; }
                })(),
                orientationPref: (function () {
                    try { return localStorage.getItem('mixer_orientation') || null; } catch (e) { return null; }
                })(),
                bodyClasses: bodyClasses
            },
            sidebarComputed: {
                sidebar: measureEl('.sidebar'),
                dockBtn: measureEl('.button-dock .dock-btn'),
                scn: measureEl('#scn'),
                sceneInfo: measureEl('#scene-info'),
                macrosBox: measureEl('.sidebar-macros'),
                macrosBtn: measureEl('.sidebar-macros .btn-macros')
            }
        };
    }

    function refreshPanel() {
        if (!preEl) return;
        preEl.textContent = JSON.stringify(collectDiagnostics(), null, 2);
    }

    function copyDiagnostics() {
        var text = JSON.stringify(collectDiagnostics(), null, 2);
        var onDone = function () {
            if (!copyBtnEl) return;
            copyBtnEl.textContent = 'COPIADO!';
            setTimeout(function () {
                if (copyBtnEl) copyBtnEl.textContent = 'COPIAR JSON';
            }, 1800);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(onDone).catch(function () {
                fallbackCopy(text, onDone);
            });
        } else {
            fallbackCopy(text, onDone);
        }
    }

    function fallbackCopy(text, cb) {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        try { document.execCommand('copy'); } catch (e) { /* noop */ }
        document.body.removeChild(ta);
        if (cb) cb();
    }

    function mountPanel() {
        if (panelEl || !document.body) return;

        panelEl = document.createElement('div');
        panelEl.id = 'deviceDiagPanel';
        panelEl.style.cssText = [
            'position:fixed',
            'top:12px',
            'left:12px',
            'z-index:999999',
            'width:min(560px, calc(100vw - 24px))',
            'max-height:calc(100vh - 24px)',
            'background:rgba(12,14,18,0.96)',
            'color:#e6edf3',
            'border:1px solid #38bdf8',
            'border-radius:10px',
            'box-shadow:0 12px 32px rgba(0,0,0,0.75)',
            'display:flex',
            'flex-direction:column',
            'font-family:ui-monospace,SFMono-Regular,Consolas,monospace',
            'font-size:12px',
            'overflow:hidden'
        ].join(';');

        var header = document.createElement('div');
        header.style.cssText = [
            'display:flex',
            'align-items:center',
            'justify-content:space-between',
            'gap:8px',
            'padding:10px 12px',
            'background:#161b22',
            'border-bottom:1px solid #30363d'
        ].join(';');

        var title = document.createElement('strong');
        title.textContent = 'DIAGNÓSTICO DE TELA (?diag=1)';
        title.style.cssText = 'color:#38bdf8;font-size:12px;letter-spacing:0.5px;';

        var actions = document.createElement('div');
        actions.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;';

        function makeBtn(label, bg, onClick) {
            var b = document.createElement('button');
            b.type = 'button';
            b.textContent = label;
            b.style.cssText = [
                'padding:6px 10px',
                'border:none',
                'border-radius:6px',
                'background:' + bg,
                'color:#fff',
                'font-weight:bold',
                'font-size:11px',
                'cursor:pointer'
            ].join(';');
            b.addEventListener('click', onClick);
            return b;
        }

        var refreshBtn = makeBtn('ATUALIZAR', '#334155', refreshPanel);
        copyBtnEl = makeBtn('COPIAR JSON', '#0284c7', copyDiagnostics);
        var closeBtn = makeBtn('FECHAR', '#dc2626', function () {
            if (panelEl) panelEl.remove();
            panelEl = null;
        });

        actions.appendChild(refreshBtn);
        actions.appendChild(copyBtnEl);
        actions.appendChild(closeBtn);
        header.appendChild(title);
        header.appendChild(actions);

        var hint = document.createElement('div');
        hint.textContent = 'Dica: se quiser testar Gamepad API, aperte qualquer botão do controle e clique em ATUALIZAR.';
        hint.style.cssText = 'padding:6px 12px;font-size:11px;color:#94a3b8;background:#0f131a;border-bottom:1px solid #21262d;';

        preEl = document.createElement('pre');
        preEl.style.cssText = [
            'margin:0',
            'padding:10px 12px',
            'overflow:auto',
            'flex:1',
            'white-space:pre-wrap',
            'word-break:break-word',
            'line-height:1.35',
            'user-select:text',
            '-webkit-user-select:text'
        ].join(';');

        panelEl.appendChild(header);
        panelEl.appendChild(hint);
        panelEl.appendChild(preEl);
        document.body.appendChild(panelEl);

        refreshPanel();
    }

    if (navigator.userAgentData && typeof navigator.userAgentData.getHighEntropyValues === 'function') {
        navigator.userAgentData
            .getHighEntropyValues(['model', 'platform', 'platformVersion', 'architecture', 'fullVersionList'])
            .then(function (vals) {
                highEntropy = vals;
                refreshPanel();
            })
            .catch(function () { /* noop */ });
    }

    window.addEventListener('resize', refreshPanel);
    window.addEventListener('orientationchange', function () { setTimeout(refreshPanel, 250); });
    window.addEventListener('gamepadconnected', refreshPanel);
    window.addEventListener('gamepaddisconnected', refreshPanel);
    window.addEventListener('load', function () {
        mountPanel();
        setTimeout(refreshPanel, 800);
    });

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', mountPanel);
    } else {
        mountPanel();
    }
})();
