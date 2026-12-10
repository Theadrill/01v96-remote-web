'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function readRepoFile(relPath) {
    return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

// ---------------------------------------------------------------------------
// Minimal DOM & Browser Environment for Running Real public_new Modules in VM
// ---------------------------------------------------------------------------

class MockClassList {
    constructor(el) {
        this.el = el;
        this._set = new Set();
    }
    _syncFromAttr(val) {
        this._set = new Set(String(val || '').split(/\s+/).filter(Boolean));
    }
    _syncToAttr() {
        this.el._className = Array.from(this._set).join(' ');
    }
    add(...cls) {
        cls.forEach((c) => {
            if (c) this._set.add(c);
        });
        this._syncToAttr();
    }
    remove(...cls) {
        cls.forEach((c) => this._set.delete(c));
        this._syncToAttr();
    }
    toggle(c, force) {
        if (force === true) {
            this.add(c);
            return true;
        }
        if (force === false) {
            this.remove(c);
            return false;
        }
        if (this._set.has(c)) {
            this.remove(c);
            return false;
        }
        this.add(c);
        return true;
    }
    contains(c) {
        return this._set.has(c);
    }
}

class MockStyle {
    constructor() {
        this._props = new Map();
    }
    setProperty(name, val) {
        this._props.set(name, String(val));
        this[name] = String(val);
    }
    getPropertyValue(name) {
        return this._props.get(name) || '';
    }
    removeProperty(name) {
        this._props.delete(name);
        delete this[name];
    }
}

function parseAttributes(rawAttrStr) {
    const attrs = {};
    if (!rawAttrStr) return attrs;
    const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*"([^"]*)")?/g;
    let m;
    while ((m = re.exec(rawAttrStr)) !== null) {
        const key = m[1];
        const val = m[2] !== undefined ? m[2] : '';
        attrs[key] = val;
    }
    return attrs;
}

const VOID_TAGS = new Set(['input', 'br', 'hr', 'img', 'rect', 'path', 'circle', 'line', 'polyline', 'polygon']);

function parseHTMLInto(html, parent, doc) {
    const cleaned = String(html || '').replace(/<!--[\s\S]*?-->/g, '');
    const stack = [parent];
    const tokenRe = /<\/?([a-zA-Z0-9_-]+)([^>]*)>|([^<]+)/g;
    let match;

    while ((match = tokenRe.exec(cleaned)) !== null) {
        const currentParent = stack[stack.length - 1];
        if (match[3] !== undefined) {
            const text = match[3];
            if (text.trim()) {
                currentParent._textChunks.push(text);
            }
            continue;
        }

        const fullToken = match[0];
        const tag = match[1].toLowerCase();
        const attrRaw = match[2] || '';
        const isClosing = fullToken.startsWith('</');

        if (isClosing) {
            for (let i = stack.length - 1; i >= 1; i--) {
                if (stack[i].tagName === tag.toUpperCase()) {
                    stack.length = i;
                    break;
                }
            }
            continue;
        }

        const el = doc.createElement(tag);
        const selfClosing = attrRaw.trim().endsWith('/') || VOID_TAGS.has(tag);
        const attrs = parseAttributes(attrRaw.replace(/\/\s*$/, ''));
        Object.keys(attrs).forEach((k) => {
            if (k === 'disabled') {
                el.disabled = true;
            }
            el.setAttribute(k, attrs[k]);
        });
        currentParent.appendChild(el);

        if (!selfClosing) {
            stack.push(el);
        }
    }
}

function matchesSingleSelector(el, sel) {
    const s = sel.trim();
    if (!s) return false;
    if (s.startsWith('#')) {
        return el.id === s.slice(1);
    }
    if (s.startsWith('.')) {
        const parts = s.slice(1).split('.');
        return parts.every((cls) => el.classList.contains(cls));
    }
    const dotIdx = s.indexOf('.');
    if (dotIdx > 0) {
        const tag = s.slice(0, dotIdx).toUpperCase();
        const classes = s.slice(dotIdx + 1).split('.');
        return el.tagName === tag && classes.every((cls) => el.classList.contains(cls));
    }
    return el.tagName === s.toUpperCase();
}

function matchesSelector(el, selectorList) {
    const groups = String(selectorList || '').split(',');
    for (const g of groups) {
        const parts = g.trim().split(/\s+/).filter(Boolean);
        if (parts.length === 0) continue;
        if (parts.length === 1) {
            if (matchesSingleSelector(el, parts[0])) return true;
        } else {
            // Match rightmost against el, and verify ancestor chain matches preceding parts
            if (!matchesSingleSelector(el, parts[parts.length - 1])) continue;
            let idx = parts.length - 2;
            let cur = el.parentNode;
            while (cur && idx >= 0) {
                if (matchesSingleSelector(cur, parts[idx])) {
                    idx--;
                }
                cur = cur.parentNode;
            }
            if (idx < 0) return true;
        }
    }
    return false;
}

class MockElement {
    constructor(tagName, ownerDocument) {
        this.tagName = String(tagName || 'div').toUpperCase();
        this.ownerDocument = ownerDocument;
        this.children = [];
        this.parentNode = null;
        this._className = '';
        this.classList = new MockClassList(this);
        this.style = new MockStyle();
        this._attrs = {};
        this._listeners = new Map();
        this._textChunks = [];
        this._textContent = '';
        this.dataset = new Proxy({}, {
            set: (target, prop, value) => {
                target[prop] = String(value);
                const kebab = String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
                this._attrs['data-' + kebab] = String(value);
                return true;
            },
            get: (target, prop) => target[prop]
        });
        this.id = '';
        this.value = '';
        this.disabled = false;
        this.title = '';
        this.clientWidth = 86;
        this.clientHeight = 200;
        this.scrollWidth = 60;
        this.offsetHeight = 38;
    }

    get className() {
        return this._className;
    }
    set className(val) {
        this._className = String(val || '');
        this._attrs['class'] = this._className;
        this.classList._syncFromAttr(this._className);
    }

    get textContent() {
        if (this._textContent) return this._textContent;
        const own = this._textChunks.join('');
        const childText = this.children.map((c) => c.textContent).join('');
        return own + childText;
    }
    set textContent(val) {
        this.children = [];
        this._textChunks = [];
        this._textContent = String(val === undefined || val === null ? '' : val);
    }

    get innerText() {
        return this.textContent;
    }
    set innerText(val) {
        this.textContent = val;
    }

    get outerHTML() {
        const tag = this.tagName.toLowerCase();
        const attrPairs = Object.entries(this._attrs).map(([k, v]) => `${k}="${v}"`);
        const openTag = attrPairs.length ? `<${tag} ${attrPairs.join(' ')}>` : `<${tag}>`;
        if (VOID_TAGS.has(tag)) return openTag;
        const inner = this._rawInnerHTML !== undefined
            ? this._rawInnerHTML
            : (this._textContent || (this._textChunks.join('') + this.children.map((c) => c.outerHTML).join('')));
        return `${openTag}${inner}</${tag}>`;
    }

    get innerHTML() {
        if (this._rawInnerHTML !== undefined) return this._rawInnerHTML;
        return this._textContent || (this._textChunks.join('') + this.children.map((c) => c.outerHTML).join(''));
    }
    set innerHTML(val) {
        this.children = [];
        this._textChunks = [];
        this._textContent = '';
        this._rawInnerHTML = String(val || '');
        if (this._rawInnerHTML) {
            parseHTMLInto(this._rawInnerHTML, this, this.ownerDocument);
        }
    }

    setAttribute(name, value) {
        const strVal = String(value);
        this._attrs[name] = strVal;
        if (name === 'id') {
            this.id = strVal;
            this.ownerDocument._registerId(strVal, this);
        } else if (name === 'class') {
            this.className = strVal;
        } else if (name === 'title') {
            this.title = strVal;
        } else if (name.startsWith('data-')) {
            const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            this.dataset[camel] = strVal;
        }
    }
    getAttribute(name) {
        if (name === 'id') return this.id || null;
        if (name === 'class') return this._className || null;
        if (name === 'title') return this.title || null;
        return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null;
    }
    removeAttribute(name) {
        delete this._attrs[name];
        if (name === 'id' && this.id) {
            this.ownerDocument._unregisterId(this.id, this);
            this.id = '';
        }
    }

    appendChild(child) {
        if (child.parentNode) {
            child.parentNode.removeChild(child);
        }
        child.parentNode = this;
        this.children.push(child);
        if (child.id) {
            this.ownerDocument._registerId(child.id, child);
        }
        return child;
    }

    removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) {
            this.children.splice(idx, 1);
            child.parentNode = null;
        }
        return child;
    }

    remove() {
        if (this.parentNode) {
            this.parentNode.removeChild(this);
        }
    }

    contains(node) {
        if (node === this) return true;
        return this.children.some((c) => c.contains(node));
    }

    closest(selector) {
        let cur = this;
        while (cur) {
            if (matchesSelector(cur, selector)) return cur;
            cur = cur.parentNode;
        }
        return null;
    }

    querySelectorAll(selector) {
        const out = [];
        const walk = (node) => {
            for (const c of node.children) {
                if (matchesSelector(c, selector)) out.push(c);
                walk(c);
            }
        };
        walk(this);
        return out;
    }

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }

    addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, []);
        this._listeners.get(type).push(fn);
    }

    removeEventListener(type, fn) {
        const list = this._listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
    }

    dispatchEvent(evt) {
        const eventObj = evt || { type: '' };
        if (!eventObj.target) eventObj.target = this;
        eventObj.currentTarget = this;
        eventObj.defaultPrevented = false;
        eventObj.preventDefault = function () { this.defaultPrevented = true; };
        eventObj.stopPropagation = function () { this._stopped = true; };
        eventObj.stopImmediatePropagation = function () { this._stoppedImmediate = true; };

        let cur = this;
        while (cur) {
            const list = cur._listeners.get(eventObj.type) || [];
            for (const fn of list) {
                fn.call(cur, eventObj);
                if (eventObj._stoppedImmediate) break;
            }
            if (eventObj._stopped || eventObj._stoppedImmediate || eventObj.bubbles === false) break;
            cur = cur.parentNode;
        }
        return !eventObj.defaultPrevented;
    }

    click() {
        return this.dispatchEvent({ type: 'click', bubbles: true });
    }

    focus() {}
    select() {}
    setPointerCapture() {}
    releasePointerCapture() {}
    getBoundingClientRect() {
        return { left: 0, top: 0, width: 100, height: 200, right: 100, bottom: 200 };
    }
}

class MockDocument {
    constructor() {
        this._ids = new Map();
        this._listeners = new Map();
        this.documentElement = new MockElement('html', this);
        this.body = new MockElement('body', this);
        this.documentElement.appendChild(this.body);
    }
    _registerId(id, el) {
        this._ids.set(id, el);
    }
    _unregisterId(id, el) {
        if (this._ids.get(id) === el) this._ids.delete(id);
    }
    createElement(tag) {
        return new MockElement(tag, this);
    }
    getElementById(id) {
        if (this._ids.has(id)) return this._ids.get(id);
        return this.documentElement.querySelector('#' + id);
    }
    querySelector(sel) {
        return this.documentElement.querySelector(sel);
    }
    querySelectorAll(sel) {
        return this.documentElement.querySelectorAll(sel);
    }
    addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, []);
        this._listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
        const list = this._listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
    }
    dispatchEvent(evt) {
        const list = this._listeners.get(evt.type) || [];
        list.forEach((fn) => fn(evt));
    }
}

function createAppSandbox(options = {}) {
    const doc = new MockDocument();
    const emittedSocketEvents = [];
    const overlayNotifications = [];
    const nameEditorCalls = [];
    const mainViewUpdates = [];
    const outsViewUpdates = [];
    const setupCoreCalls = [];
    const eqSyncCalls = [];

    const channelStates = Array.from({ length: 40 }, () => ({
        value: 500,
        on: true,
        solo: false,
        pan: 0,
        phase: false,
        att: 0,
        paired: false,
        patch: 1,
        buses: new Array(8).fill(false),
        stereo: true,
        insert: { on: false, position: 0, patch_in: 0 },
        gate: { on: false, thresh: -400, range: 400, attack: 5, hold: 100, decay: 200 },
        comp: { on: false, thresh: -200, ratio: 3, attack: 10, release: 50, gain: 0, knee: 2 },
        eq: {
            on: false,
            mode: 0,
            low: { f: 32, g: 0, q: 20, hpfOn: 0 },
            lowmid: { f: 60, g: 0, q: 20 },
            himid: { f: 84, g: 0, q: 20 },
            high: { f: 108, g: 0, q: 20, lpfOn: 0 }
        }
    }));

    const mixesState = Array.from({ length: 8 }, () => ({
        value: 400,
        on: true,
        solo: false,
        paired: false,
        eq: { on: false, mode: 0, low: { f: 32, g: 0, q: 20 }, lowmid: { f: 60, g: 0, q: 20 }, himid: { f: 84, g: 0, q: 20 }, high: { f: 108, g: 0, q: 20 } }
    }));

    const busesState = Array.from({ length: 8 }, () => ({
        value: 400,
        on: true,
        solo: false,
        paired: false,
        pan: 0,
        eq: { on: false, mode: 0, low: { f: 32, g: 0, q: 20 }, lowmid: { f: 60, g: 0, q: 20 }, himid: { f: 84, g: 0, q: 20 }, high: { f: 108, g: 0, q: 20 } }
    }));

    const masterState = {
        value: 823,
        on: true,
        solo: false,
        pan: 0,
        eq: { on: false, mode: 0, low: { f: 32, g: 0, q: 20 }, lowmid: { f: 60, g: 0, q: 20 }, himid: { f: 84, g: 0, q: 20 }, high: { f: 108, g: 0, q: 20 } }
    };

    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        Date,
        Math,
        Array,
        Object,
        String,
        Number,
        Boolean,
        JSON,
        Promise,
        Set,
        Map,
        RegExp,
        Event: class Event { constructor(type, opts) { this.type = type; Object.assign(this, opts); } },
        CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; Object.assign(this, opts || {}); } },
        requestAnimationFrame: (fn) => fn(),
        document: doc,
        layoutMode: options.layoutMode || 'desktop',
        musicianMode: false,
        technicianMixMode: false,
        activeMix: 1,
        activeConfigChannel: null,
        activeConfigTab: 'aux',
        layerNavEnabled: false,
        activeLayerStart: 0,
        appReady: true,
        channelStates,
        mixesState,
        busesState,
        masterState,
        lockedChannels: [],
        resolvedNames: {},
        globalOutPatches: null,
        socket: {
            emit: (event, payload) => emittedSocketEvents.push({ event, payload })
        },
        OverlayInfo: {
            show: (type, msg) => overlayNotifications.push({ type, msg })
        },
        openNameEditor: (ch) => nameEditorCalls.push(ch),
        getChannelStateById: (id) => {
            if (id === 'master' || id === 52) return masterState;
            if (typeof id === 'number') {
                if (id >= 0 && id <= 31) return channelStates[id];
                if (id >= 36 && id <= 43) return mixesState[id - 36];
                if (id >= 44 && id <= 51) return busesState[id - 44];
                if (id >= 60 && id <= 67) return channelStates[32 + (id - 60)];
            }
            return null;
        },
        getChannelLabel: (globalCh) => {
            if (globalCh >= 0 && globalCh <= 31) return 'CH ' + (globalCh + 1);
            if (globalCh >= 36 && globalCh <= 43) return 'AUX ' + (globalCh - 35);
            if (globalCh >= 44 && globalCh <= 51) return 'BUS ' + (globalCh - 43);
            if (globalCh >= 60 && globalCh <= 67) return 'ST IN ' + (Math.floor((globalCh - 60) / 2) + 1);
            if (globalCh === 52) return 'MASTER';
            return 'CH ' + globalCh;
        },
        getChannelParamPrefix: (id) => {
            if (id === 'master' || id === 52) return 'kStereo';
            if (id >= 36 && id <= 43) return 'kAUX';
            if (id >= 44 && id <= 51) return 'kBus';
            return 'kInput';
        },
        rawToDb: (v) => (v === 0 ? '-∞' : `${((v / 1023) * 10).toFixed(2)} dB`),
        initUI: () => {},
        renderRouting: () => {},
        MainView: {
            updateChannel: (ch, val, on, solo) => mainViewUpdates.push({ type: 'channel', ch, val, on, solo }),
            updatePan: (ch, pan) => mainViewUpdates.push({ type: 'pan', ch, pan }),
            updateLock: () => {},
            getStrip: () => ({
                refreshPatch: () => mainViewUpdates.push({ type: 'refreshPatch' })
            })
        },
        OutsView: {
            updateChannel: (ch, val, on, solo) => outsViewUpdates.push({ type: 'channel', ch, val, on, solo }),
            updatePan: (ch, pan) => outsViewUpdates.push({ type: 'pan', ch, pan }),
            getStrip: () => ({
                setLockState: () => {},
                refreshPatch: () => outsViewUpdates.push({ type: 'refreshPatch' })
            })
        },
        ChannelSetupCore: {
            getActiveChannel: () => sandbox.activeConfigChannel,
            updateChannel: (ch, val) => setupCoreCalls.push({ type: 'channel', ch, val }),
            updatePan: (ch, pan) => setupCoreCalls.push({ type: 'pan', ch, pan }),
            updatePatch: (ch) => setupCoreCalls.push({ type: 'patch', ch })
        },
        PatchRegistry: {
            setInputPatch: (ch, val) => mainViewUpdates.push({ type: 'setInputPatch', ch, val }),
            getChannelInput: (ch) => 'AD ' + (ch + 1),
            getPairedChannelInput: (ch) => 'AD ' + (ch + 1) + '/' + (ch + 2),
            getStereoInInput: (idx) => 'ST ' + (idx + 1),
            getMixOutput: (idx) => 'OMNI ' + (idx + 1),
            getBusOutput: (idx) => 'BUS ' + (idx + 1),
            getStereoOutput: () => 'OMNI 1/2'
        },
        initEQEngine: (ch) => eqSyncCalls.push({ fn: 'initEQEngine', ch }),
        updateEQFadersUI: () => eqSyncCalls.push({ fn: 'updateEQFadersUI' }),
        __records: {
            emittedSocketEvents,
            overlayNotifications,
            nameEditorCalls,
            mainViewUpdates,
            outsViewUpdates,
            setupCoreCalls,
            eqSyncCalls
        }
    };

    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);

    const filesToLoad = [
        'public_new/vendor/js-yaml/js-yaml.min.js',
        'public_new/modules/services/theme-engine.js',
        'public_new/modules/components/modals/confirm-modal.js',
        'public_new/modules/services/channel_lock.js',
        'public_new/modules/services/copy_paste.js',
        'public_new/modules/components/modals/channel-actions-modal.js',
        'public_new/modules/components/channel_strip.js'
    ];

    for (const f of filesToLoad) {
        vm.runInContext(readRepoFile(f), sandbox, { filename: f });
    }

    return sandbox;
}

// ---------------------------------------------------------------------------
// 1. Theme YAML & ThemeEngine Tests
// ---------------------------------------------------------------------------

test('default.yaml preserves mandatory comments and ThemeEngine applies new modal & strip CSS vars', () => {
    const yamlContent = readRepoFile('public_new/themes/default.yaml');
    assert.ok(yamlContent.includes('# ENDOFHEADER'), 'YAML must keep # ENDOFHEADER comment');
    assert.ok(yamlContent.includes('# Modal de confirmação'), 'YAML must keep confirm_modal comment');
    assert.ok(yamlContent.includes('# Trava de canal'), 'YAML must keep channel_lock comment');
    assert.ok(yamlContent.includes('# Channel strip'), 'YAML must keep channel_strip comment');

    const sb = createAppSandbox();
    sb.ThemeEngine.apply(yamlContent);

    const rootStyle = sb.document.documentElement.style;
    assert.equal(rootStyle.getPropertyValue('--confirm-modal-btn-accent'), '#7e22ce');
    assert.equal(rootStyle.getPropertyValue('--confirm-modal-btn-disabled-bg'), '#232323');
    assert.equal(rootStyle.getPropertyValue('--confirm-modal-btn-disabled-color'), '#666666');
    assert.equal(rootStyle.getPropertyValue('--confirm-modal-btn-disabled-opacity'), '0.55');

    assert.equal(rootStyle.getPropertyValue('--strip-desk-header-action-color'), '#9ca3af');
    assert.equal(rootStyle.getPropertyValue('--strip-desk-header-action-hover-color'), '#ffffff');
    assert.equal(rootStyle.getPropertyValue('--strip-desk-header-action-hover-bg'), 'rgba(255, 255, 255, 0.14)');
    assert.equal(rootStyle.getPropertyValue('--strip-desk-header-lock-color'), '#ef4444');
    assert.equal(rootStyle.getPropertyValue('--strip-desk-header-lock-hover-bg'), 'rgba(239, 68, 68, 0.18)');
});

// ---------------------------------------------------------------------------
// 2. ConfirmModal Tests (disabled, subtitle, modalClass, chaining race fix)
// ---------------------------------------------------------------------------

test('ConfirmModal supports disabled buttons, subtitles safely via textContent, and modalClass', async () => {
    const sb = createAppSandbox();
    const promise = sb.ConfirmModal.show({
        title: 'Teste',
        message: 'Corpo',
        type: 'info',
        modalClass: 'confirm-modal-content--actions',
        buttons: [
            { label: 'COLAR CANAL', subtitle: '<img src=x> EQ DE CH 1', type: 'accent', action: 'paste', disabled: true },
            { label: 'RENOMEAR', type: 'primary', action: 'rename' }
        ]
    });

    const content = sb.document.querySelector('.confirm-modal-content');
    assert.ok(content.classList.contains('confirm-modal-content--actions'));

    const btns = sb.document.querySelectorAll('.confirm-modal-btn');
    assert.equal(btns.length, 2);

    const disabledBtn = btns[0];
    assert.equal(disabledBtn.disabled, true);
    assert.ok(disabledBtn.classList.contains('confirm-modal-btn--disabled'));
    assert.ok(disabledBtn.classList.contains('confirm-modal-btn--with-sub'));
    assert.equal(disabledBtn.querySelector('.confirm-modal-btn-title').textContent, 'COLAR CANAL');
    assert.equal(disabledBtn.querySelector('.confirm-modal-btn-sub').textContent, '<img src=x> EQ DE CH 1');

    // Clicking disabled button must NOT resolve or close
    disabledBtn.click();
    assert.equal(sb.document.getElementById('confirmModalOverlay').style.display, 'flex');

    // Clicking active button resolves action
    btns[1].click();
    const res = await promise;
    assert.equal(res, 'rename');
    await new Promise((r) => setTimeout(r, 220));
});

test('ConfirmModal avoids close-timer race when chaining two modals sequentially', async () => {
    const sb = createAppSandbox();
    const overlay = () => sb.document.getElementById('confirmModalOverlay');

    const p1 = sb.ConfirmModal.show({
        title: 'Primeiro',
        buttons: [{ label: 'IR', action: 'go' }]
    });
    sb.document.querySelector('.confirm-modal-btn').click();

    let p2;
    await p1.then(() => {
        p2 = sb.ConfirmModal.show({
            title: 'Segundo',
            confirmText: 'OK'
        });
    });

    // Wait longer than the 200ms fade-out timer of modal 1
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(overlay().style.display, 'flex');
    assert.equal(sb.document.querySelector('.confirm-modal-header').textContent, 'Segundo');

    sb.document.querySelector('.confirm-modal-btn').click();
    const secondRes = await p2;
    assert.equal(secondRes, true);
});

// ---------------------------------------------------------------------------
// 3. ChannelLock Tests
// ---------------------------------------------------------------------------

test('ChannelLock resolves custom/global names, paired titles, and canLock rules', () => {
    const sb = createAppSandbox();
    sb.resolvedNames[5] = { name: 'VOZ PRINCIPAL', short: 'VOZ', source: 'custom' };
    sb.resolvedNames[6] = { name: 'CH 7', short: 'CH 7', source: 'physical' };
    sb.channelStates[0].paired = true;
    sb.resolvedNames[0] = { name: 'TECLADO', short: 'TECL', source: 'global' };

    assert.equal(sb.ChannelLock.canLock(5), true);
    assert.equal(sb.ChannelLock.canLock(36), true);
    assert.equal(sb.ChannelLock.canLock(44), true);
    assert.equal(sb.ChannelLock.canLock(52), true);
    assert.equal(sb.ChannelLock.canLock('master'), true);
    assert.equal(sb.ChannelLock.canLock(60), false); // ST IN cannot lock
    assert.equal(sb.ChannelLock.canLock('st0'), false);

    const d5 = sb.ChannelLock.resolveChannelDisplay(5);
    assert.equal(d5.lockId, 'CH6');
    assert.equal(d5.baseLabel, 'CH 6');
    assert.equal(d5.displayName, 'CH 6 — VOZ PRINCIPAL');

    // Should not duplicate "CH 7 — CH 7"
    const d6 = sb.ChannelLock.resolveChannelDisplay(6);
    assert.equal(d6.displayName, 'CH 7');

    const dPair = sb.ChannelLock.resolveChannelDisplay(0);
    assert.equal(dPair.baseLabel, 'CH 1 + 2');
    assert.equal(dPair.displayName, 'CH 1 + 2 — TECLADO');
});

test('ChannelLock confirmToggleChannelLock displays explicit warning and emits only on confirm', async () => {
    const sb = createAppSandbox();
    sb.resolvedNames[5] = { name: '<script>VOZ</script>', source: 'custom' };

    sb.ChannelLock.toggleLock(5);
    const header = sb.document.querySelector('.confirm-modal-header').textContent;
    const msg = sb.document.querySelector('.confirm-modal-message').innerHTML;
    assert.equal(header, 'TRAVAR CANAL CH 6');
    assert.ok(msg.includes('lock-modal-notice'));
    assert.ok(!msg.includes('<script>VOZ</script>'), 'Must escape HTML in channel names');
    assert.ok(!msg.includes('<SCRIPT>VOZ</SCRIPT>'), 'Must escape uppercased HTML tags in channel names');
    assert.ok(msg.includes('&lt;SCRIPT&gt;VOZ&lt;/SCRIPT&gt;'));

    // Cancel first -> must not emit
    const btns1 = sb.document.querySelectorAll('.confirm-modal-btn');
    btns1[1].click();
    await new Promise((r) => setTimeout(r, 230));
    assert.equal(sb.__records.emittedSocketEvents.length, 0);

    // Confirm -> emits toggle_channel_lock for CH6
    sb.ChannelLock.toggleLock(5);
    const btns2 = sb.document.querySelectorAll('.confirm-modal-btn');
    btns2[0].click();
    await new Promise((r) => setTimeout(r, 230));
    assert.deepEqual(JSON.parse(JSON.stringify(sb.__records.emittedSocketEvents)), [
        { event: 'toggle_channel_lock', payload: { channel: 'CH6' } }
    ]);
});

// ---------------------------------------------------------------------------
// 4. CopyPaste Tests (interoperability, capability rules, paste UI sync)
// ---------------------------------------------------------------------------

test('CopyPaste normalizes IDs and respects EQ-only vs Full-Channel capabilities', async () => {
    const sb = createAppSandbox();
    assert.equal(sb.CopyPaste.normalizeChannelId('CH6'), 5);
    assert.equal(sb.CopyPaste.normalizeChannelId('MIX2'), 37);
    assert.equal(sb.CopyPaste.normalizeChannelId('BUS3'), 46);
    assert.equal(sb.CopyPaste.normalizeChannelId('master'), 52);
    assert.equal(sb.CopyPaste.supportsFullChannelCopy(0), true);
    assert.equal(sb.CopyPaste.supportsFullChannelCopy(60), true);
    assert.equal(sb.CopyPaste.supportsFullChannelCopy(36), false);
    assert.equal(sb.CopyPaste.supportsFullChannelCopy(52), false);

    // Input channel copy modal shows BOTH EQ and Full Channel
    const pInput = sb.CopyPaste.openChannelCopyOptions(0);
    let labels = sb.document.querySelectorAll('.confirm-modal-btn').map((b) => b.textContent);
    assert.deepEqual(labels, ['COPIAR APENAS EQ', 'COPIAR CANAL TODO', 'CANCELAR']);
    sb.document.querySelectorAll('.confirm-modal-btn')[2].click();
    await pInput;
    await new Promise((r) => setTimeout(r, 220));

    // MIX channel copy modal shows ONLY EQ + CANCELAR
    const pMix = sb.CopyPaste.openChannelCopyOptions(36);
    labels = sb.document.querySelectorAll('.confirm-modal-btn').map((b) => b.textContent);
    assert.deepEqual(labels, ['COPIAR APENAS EQ', 'CANCELAR']);
    sb.document.querySelectorAll('.confirm-modal-btn')[1].click();
    await pMix;
    await new Promise((r) => setTimeout(r, 220));
});

test('CopyPaste supports bidirectional clipboard between EQ tab and main view, updating UI on paste', async () => {
    const sb = createAppSandbox();
    sb.channelStates[0].value = 777;
    sb.channelStates[0].pan = -20;
    sb.channelStates[0].patch = 4;
    sb.channelStates[5].patch = 9;
    sb.channelStates[0].on = false; // should NOT overwrite target's live ON state
    sb.channelStates[0].eq.on = true;
    sb.channelStates[0].eq.low.g = 45;
    sb.resolvedNames[0] = { name: 'VIOLAO', source: 'custom' };
    sb.resolvedNames[5] = { name: 'BAIXO', source: 'custom' };

    // Copy full channel from CH 1
    sb.CopyPaste.copyFullChannel(0);
    assert.equal(sb.contextClipboard.data.patch, undefined, 'Full channel copy must NOT include input patch');
    assert.equal(sb.CopyPaste.canPasteToChannel(5), true);
    assert.equal(sb.CopyPaste.canPasteToChannel(36), false); // MIX incompatible with full_channel

    // Also works in EQ tab
    sb.activeConfigChannel = 5;
    sb.activeConfigTab = 'eq';
    assert.equal(sb.contextClipboard.validateTarget(), true);

    // Paste from outside EQ tab (main view context)
    sb.activeConfigChannel = null;
    sb.activeConfigTab = 'aux';
    sb.channelStates[5].on = true;

    const started = sb.CopyPaste.pasteToChannel(5);
    assert.equal(started, true);
    assert.equal(sb.document.querySelector('.confirm-modal-header').textContent, 'Colar Canal Inteiro');

    // Confirm paste (~70 throttled commands * 20ms + 200ms modal close)
    sb.document.querySelectorAll('.confirm-modal-btn')[0].click();
    await new Promise((r) => setTimeout(r, 1850));

    assert.equal(sb.channelStates[5].value, 777);
    assert.equal(sb.channelStates[5].pan, -20);
    assert.equal(sb.channelStates[5].patch, 9, 'Target input patch must NOT be overwritten');
    assert.equal(sb.channelStates[5].on, true, 'ON/mute state must remain unchanged (Live Safe)');
    assert.equal(sb.channelStates[5].eq.low.g, 45);
    assert.ok(sb.__records.mainViewUpdates.some((u) => u.type === 'channel' && u.ch === 5 && u.val === 777));
    assert.ok(sb.__records.mainViewUpdates.some((u) => u.type === 'pan' && u.ch === 5 && u.pan === -20));
    assert.equal(sb.__records.mainViewUpdates.some((u) => u.type === 'setInputPatch'), false, 'setInputPatch must NOT be called');
    assert.equal(sb.__records.emittedSocketEvents.some((e) => e.event === 'control' && e.payload.type === 'kChannelInput/kChannelIn'), false, 'kChannelInput/kChannelIn must NOT be emitted');
    assert.ok(sb.__records.emittedSocketEvents.some((e) => e.event === 'control' && e.payload.type === 'kInputFader/kFader' && e.payload.channel === 5));

    // Locked target cannot paste
    sb.lockedChannels = ['CH6'];
    const blocked = sb.CopyPaste.pasteToChannel(5);
    assert.equal(blocked, false);
    assert.ok(sb.__records.overlayNotifications.some((n) => n.msg.includes('DESTRAVE')));

    // EQ-only copy works on MIX too and syncs EQ UI when EQ tab is open
    sb.lockedChannels = [];
    sb.CopyPaste.copyEQOnly(0);
    assert.equal(sb.CopyPaste.canPasteToChannel(36), true);

    const eqOnBtn = sb.document.createElement('button');
    eqOnBtn.id = 'headerBtnEQOn';
    sb.document.body.appendChild(eqOnBtn);

    sb.activeConfigChannel = 36;
    sb.activeConfigTab = 'eq';
    sb.CopyPaste.pasteToChannel(36);
    sb.document.querySelectorAll('.confirm-modal-btn')[0].click();
    await new Promise((r) => setTimeout(r, 750));

    assert.ok(sb.__records.eqSyncCalls.some((c) => c.fn === 'initEQEngine' && c.ch === 36));
    assert.ok(sb.__records.eqSyncCalls.some((c) => c.fn === 'updateEQFadersUI'));
    assert.equal(eqOnBtn.classList.contains('on-active'), true);
});

// ---------------------------------------------------------------------------
// 5. ChannelActionsModal Tests
// ---------------------------------------------------------------------------

test('ChannelActionsModal builds unified buttons & states for unlocked, locked, clipboard, ST IN, config, and musician mode', async () => {
    const sb = createAppSandbox();
    sb.resolvedNames[5] = { name: 'GUITARRA', source: 'custom' };

    // A) Unlocked input with empty clipboard
    let ctx = sb.ChannelActionsModal.resolveChannelContext(5, { context: 'main' });
    let cfg = sb.ChannelActionsModal.buildModalConfig(ctx);
    assert.equal(cfg.title, 'OPERAÇÕES — CH 6');
    assert.ok(cfg.message.includes('CH 6 — GUITARRA'));
    assert.deepEqual(
        JSON.parse(JSON.stringify(cfg.buttons.map((b) => ({ label: b.label, disabled: !!b.disabled, subtitle: b.subtitle || null })))),
        [
            { label: 'TRAVAR CANAL', disabled: false, subtitle: null },
            { label: 'RENOMEAR CANAL', disabled: false, subtitle: null },
            { label: 'COPIAR CANAL', disabled: false, subtitle: null },
            { label: 'COLAR CANAL', disabled: true, subtitle: 'MEMÓRIA VAZIA' },
            { label: 'CANCELAR', disabled: false, subtitle: null }
        ]
    );

    // B) Locked input even with clipboard populated -> PASTE disabled with DESTRAVE PARA COLAR
    sb.CopyPaste.copyEQOnly(0);
    sb.lockedChannels = ['CH6'];
    ctx = sb.ChannelActionsModal.resolveChannelContext(5, { context: 'main' });
    cfg = sb.ChannelActionsModal.buildModalConfig(ctx);
    assert.ok(cfg.message.includes('channel-actions-status-badge'));
    assert.equal(cfg.buttons[0].label, 'DESTRAVAR CANAL');
    assert.equal(cfg.buttons[3].disabled, true);
    assert.equal(cfg.buttons[3].subtitle, 'DESTRAVE PARA COLAR');

    // C) Unlocked input with EQ copied -> PASTE enabled with EQ subtitle
    sb.lockedChannels = [];
    ctx = sb.ChannelActionsModal.resolveChannelContext(5, { context: 'main' });
    cfg = sb.ChannelActionsModal.buildModalConfig(ctx);
    assert.equal(cfg.buttons[3].disabled, false);
    assert.equal(cfg.buttons[3].subtitle, 'EQ DE CH 1');

    // D) MIX 1 with full_channel copied -> PASTE disabled as INCOMPATÍVEL
    sb.CopyPaste.copyFullChannel(0);
    ctx = sb.ChannelActionsModal.resolveChannelContext(36, { context: 'outs' });
    cfg = sb.ChannelActionsModal.buildModalConfig(ctx);
    assert.equal(cfg.buttons[3].disabled, true);
    assert.equal(cfg.buttons[3].subtitle, 'INCOMPATÍVEL COM ESTE CANAL');

    // E) ST IN (60) -> no lock button
    ctx = sb.ChannelActionsModal.resolveChannelContext(60, { context: 'outs' });
    cfg = sb.ChannelActionsModal.buildModalConfig(ctx);
    assert.deepEqual(Array.from(cfg.buttons.map((b) => b.label)), ['RENOMEAR CANAL', 'COPIAR CANAL', 'COLAR CANAL', 'CANCELAR']);
    assert.equal(cfg.buttons[2].disabled, false);

    // F) Inside Channel Config (aux tab) -> isolated rename modal
    sb.activeConfigChannel = 0;
    ctx = sb.ChannelActionsModal.resolveChannelContext(36);
    cfg = sb.ChannelActionsModal.buildModalConfig(ctx);
    assert.deepEqual(Array.from(cfg.buttons.map((b) => b.label)), ['RENOMEAR CANAL', 'CANCELAR']);

    // G) Musician mode blocks modal completely
    sb.activeConfigChannel = null;
    sb.musicianMode = true;
    assert.equal(sb.ChannelActionsModal.open(5, { context: 'main' }), undefined);

    // H) Delegation test: rename action opens name editor
    sb.musicianMode = false;
    const pOpen = sb.ChannelActionsModal.open(5, { context: 'main' });
    sb.document.querySelectorAll('.confirm-modal-btn')[1].click(); // RENOMEAR CANAL
    await pOpen;
    await new Promise((r) => setTimeout(r, 220));
    assert.deepEqual(Array.from(sb.__records.nameEditorCalls), [5]);
});

// ---------------------------------------------------------------------------
// 6. ChannelStrip Desktop Icon, Right-Click & Single-Click Regression Tests
// ---------------------------------------------------------------------------

test('ChannelStrip renders 3-dot icon when unlocked, switches to lock icon when locked, and fires once per click', () => {
    const sb = createAppSandbox({ layoutMode: 'desktop' });
    const actionsEvents = [];

    const strip = new sb.ChannelStrip({
        id: 5,
        evtCh: 5,
        type: 'input',
        layout: 'desktop',
        isLocked: false,
        callbacks: {
            actions_click: (data) => actionsEvents.push(data)
        }
    });

    const el = strip.render();
    const slotRight = el.querySelector('.desk-slot-right');
    assert.ok(slotRight, '.desk-slot-right must exist');
    assert.ok(slotRight.innerHTML.includes('<circle'), 'Unlocked desktop header must show 3-dot kebab icon');
    assert.ok(!slotRight.innerHTML.includes('<rect'), 'Unlocked desktop header must NOT show lock icon');

    // Click .desk-slot-right -> must fire actions_click EXACTLY ONCE (no duplicate listener!)
    slotRight.click();
    assert.equal(actionsEvents.length, 1);
    assert.equal(actionsEvents[0].target, 'slot');

    // Right-click on desktop strip -> must open actions modal and preventDefault
    const ctxEvt = { type: 'contextmenu', bubbles: true };
    el.dispatchEvent(ctxEvt);
    assert.equal(ctxEvt.defaultPrevented, true);
    assert.equal(actionsEvents.length, 2);
    assert.equal(actionsEvents[1].target, 'contextmenu');

    // Lock the strip -> header swaps to lock SVG and overlay badge opens actions modal
    strip.setLockState(true);
    assert.ok(el.classList.contains('is-locked'));
    assert.ok(slotRight.innerHTML.includes('<rect'), 'Locked desktop header must show lock icon');
    const badge = el.querySelector('.desk-lock-overlay .lock-badge-btn');
    assert.ok(badge, 'Locked desktop strip must render overlay lock badge');
    badge.click();
    assert.equal(actionsEvents.length, 3);
    assert.equal(actionsEvents[2].target, 'badge');

    // Unlock -> restores 3-dot icon and removes overlay
    strip.setLockState(false);
    assert.ok(slotRight.innerHTML.includes('<circle'));
    assert.equal(el.querySelector('.desk-lock-overlay'), null);

    // Macro Fader ignores contextmenu
    const macroEvents = [];
    const macroStrip = new sb.ChannelStrip({
        id: 'macro',
        evtCh: 'macro',
        type: 'macro',
        mode: 'macro',
        layout: 'desktop',
        callbacks: {
            actions_click: (data) => macroEvents.push(data)
        }
    });
    const macroEl = macroStrip.render();
    macroEl.dispatchEvent({ type: 'contextmenu', bubbles: true });
    assert.equal(macroEvents.length, 0);
});

// ---------------------------------------------------------------------------
// 7. End-to-End Modal Chaining + MainView / OutsView Integration Tests
// ---------------------------------------------------------------------------

test('ChannelActionsModal chains cleanly into Lock confirmation, Copy options, and Paste confirmation', async () => {
    const sb = createAppSandbox({ layoutMode: 'desktop' });
    sb.resolvedNames[0] = { name: 'BUMBO', source: 'custom' };
    sb.resolvedNames[1] = { name: 'CAIXA', source: 'custom' };

    // 1. Open modal for CH 1 -> choose TRAVAR CANAL -> verify lock confirmation stays open
    const p1 = sb.ChannelActionsModal.open(0, { context: 'main' });
    sb.document.querySelectorAll('.confirm-modal-btn')[0].click();
    await p1;
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(sb.document.getElementById('confirmModalOverlay').style.display, 'flex');
    assert.equal(sb.document.querySelector('.confirm-modal-header').textContent, 'TRAVAR CANAL CH 1');
    sb.document.querySelectorAll('.confirm-modal-btn')[1].click(); // cancel lock
    await new Promise((r) => setTimeout(r, 230));

    // 2. Open modal for CH 1 -> choose COPIAR CANAL -> choose COPIAR CANAL TODO
    const p2 = sb.ChannelActionsModal.open(0, { context: 'main' });
    sb.document.querySelectorAll('.confirm-modal-btn')[2].click(); // COPIAR CANAL
    await p2;
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(sb.document.querySelector('.confirm-modal-header').textContent, 'Opções de Cópia');
    sb.document.querySelectorAll('.confirm-modal-btn')[1].click(); // COPIAR CANAL TODO
    await new Promise((r) => setTimeout(r, 230));
    assert.equal(sb.contextClipboard.type, 'full_channel');
    assert.equal(sb.contextClipboard.sourceId, 0);

    // 3. Open modal for CH 2 -> COLAR CANAL is enabled -> opens Colar Canal Inteiro confirmation
    const p3 = sb.ChannelActionsModal.open(1, { context: 'main' });
    const btns3 = sb.document.querySelectorAll('.confirm-modal-btn');
    assert.equal(btns3[3].disabled, false);
    assert.equal(btns3[3].querySelector('.confirm-modal-btn-sub').textContent, 'TUDO DE CH 1 (BUMBO)');
    btns3[3].click();
    await p3;
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(sb.document.getElementById('confirmModalOverlay').style.display, 'flex');
    assert.equal(sb.document.querySelector('.confirm-modal-header').textContent, 'Colar Canal Inteiro');
});

test('MainView and OutsView wire header actions and lock updates cleanly', () => {
    const sb = createAppSandbox({ layoutMode: 'desktop' });
    sb.NUM_CHANNELS = 4;
    const faders = sb.document.createElement('div');
    faders.id = 'faders-container';
    const master = sb.document.createElement('div');
    master.id = 'master-container';
    sb.document.body.appendChild(faders);
    sb.document.body.appendChild(master);

    vm.runInContext(readRepoFile('public_new/modules/screens/main_view.js'), sb, { filename: 'main_view.js' });
    vm.runInContext(readRepoFile('public_new/modules/screens/outs_view.js'), sb, { filename: 'outs_view.js' });

    sb.MainView.render();
    const firstSlot = faders.querySelector('.channel-strip-wrapper .desk-slot-right');
    assert.ok(firstSlot, 'MainView must render .desk-slot-right');
    firstSlot.click();
    assert.equal(sb.document.querySelector('.confirm-modal-header').textContent, 'OPERAÇÕES — CH 1');

    // Switch to OutsView, verify getStrip and updateLockedChannelsUI
    sb.OutsView.render();
    assert.ok(sb.OutsView.getStrip(36), 'OutsView must expose getStrip for MIX 1');
    assert.ok(sb.OutsView.getStrip('master'), 'OutsView must expose getStrip for MASTER');
    sb.lockedChannels = ['MIX1', 'MASTER'];
    sb.updateLockedChannelsUI();
    assert.equal(sb.OutsView.getStrip(36).config.isLocked, true);
    assert.equal(sb.OutsView.getStrip('master').config.isLocked, true);

    const mixSlot = sb.OutsView.getStrip(36).element.querySelector('.desk-slot-right');
    mixSlot.click();
    assert.equal(sb.document.querySelector('.confirm-modal-header').textContent, 'OPERAÇÕES — MIX 1');

    // Verify locked desktop header slot z-index stays above .desk-lock-overlay (z-index: 50)
    const stripCss = readRepoFile('public_new/styles/components/channel_strip.css');
    const lockedSlotMatch = stripCss.match(/\.channel-strip-wrapper\.is-locked\s+\.desk-slot-right\s*\{([^}]*)\}/);
    assert.ok(lockedSlotMatch, 'Locked .desk-slot-right CSS rule must exist');
    const zMatch = lockedSlotMatch[1].match(/z-index\s*:\s*(\d+)/);
    assert.ok(zMatch && parseInt(zMatch[1], 10) > 50, 'Locked .desk-slot-right z-index must be > 50');
});

