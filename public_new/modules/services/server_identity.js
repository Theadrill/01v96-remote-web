/**
 * =========================================================================================
 * SERVICE: Server Identity (server_identity.js)
 * =========================================================================================
 * Responsabilidade:
 * - Fonte única de verdade do nome da mesa configurado no servidor (serverName).
 * - Escritas acontecem via window.setServerName() (shim definido aqui; o fallback
 *   em core/globals.js vale apenas até este service carregar).
 * - setName() normaliza, ignora valor repetido (dedupe) e notifica os assinantes.
 * - subscribe(fn) registra um consumidor (ex.: PageTitleService, sidebar) e o chama
 *   imediatamente com o nome atual; retorna a função de unsubscribe.
 * - Espelha o valor em window.serverName para leitores legados (macros/getDeskName,
 *   smart_channel_toggler, setup) que ainda não foram migrados para este service.
 * =========================================================================================
 */

(function () {
    class ServerIdentityService {
        constructor() {
            this._subscribers = new Set();
            this._name = this._normalize(typeof window !== 'undefined' ? window.serverName : null);
            window.serverName = this._name;

            const self = this;
            window.setServerName = function (name) {
                return self.setName(name);
            };
        }

        _normalize(name) {
            if (name === null || name === undefined) return null;
            const trimmed = String(name).trim();
            return trimmed || null;
        }

        getName() {
            return this._name;
        }

        subscribe(fn) {
            if (typeof fn !== 'function') return function () { };
            this._subscribers.add(fn);
            try {
                fn(this._name);
            } catch (e) {
                console.error('[ServerIdentity] Subscriber error (initial):', e);
            }
            const self = this;
            return function () { self._subscribers.delete(fn); };
        }

        setName(name) {
            const normalized = this._normalize(name);
            window.serverName = normalized;
            if (normalized === this._name) return this._name;
            this._name = normalized;
            this._subscribers.forEach(fn => {
                try { fn(normalized); } catch (e) { console.error('[ServerIdentity] Subscriber error:', e); }
            });
            return this._name;
        }
    }

    window.ServerIdentity = new ServerIdentityService();
})();
