/**
 * =========================================================================================
 * SERVICE: Page Title (page_title.js)
 * =========================================================================================
 * Responsabilidade:
 * - Formatar e aplicar o título da aba do navegador (document.title).
 * - Título padrão (sem mesa conectada): "01V96 - LIVE SAFE" (mesmo do <title> estático).
 * - Com nome da mesa: "<nome configurado no servidor> - 01V96".
 * O nome é centralizado no ServerIdentityService (services/server_identity.js);
 * este service assina as trocas de nome e aplica o título. Sem o identity
 * service, sincroniza a partir de window.serverName.
 * =========================================================================================
 */

(function () {
    class PageTitleService {
        constructor() {
            this._brand = '01V96';
            this._defaultTitle = '01V96 - LIVE SAFE';
            if (typeof window !== 'undefined' && window.ServerIdentity && typeof window.ServerIdentity.subscribe === 'function') {
                window.ServerIdentity.subscribe((name) => this.setDeskName(name));
            } else {
                this.sync();
            }
        }

        _normalize(name) {
            if (name === null || name === undefined) return '';
            return String(name).trim().replace(/\s+/g, ' ');
        }

        formatTitle(serverName) {
            const name = this._normalize(serverName);
            return name ? `${name} - ${this._brand}` : this._defaultTitle;
        }

        setDeskName(serverName) {
            const title = this.formatTitle(serverName);
            if (typeof document !== 'undefined' && document.title !== title) {
                document.title = title;
            }
            return title;
        }

        reset() {
            return this.setDeskName(null);
        }

        sync() {
            let current = null;
            if (typeof window !== 'undefined') {
                current = (window.ServerIdentity && typeof window.ServerIdentity.getName === 'function')
                    ? window.ServerIdentity.getName()
                    : window.serverName;
            }
            return this.setDeskName(current);
        }
    }

    window.PageTitleService = new PageTitleService();
})();
