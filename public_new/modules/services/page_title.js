/**
 * =========================================================================================
 * SERVICE: Page Title (page_title.js)
 * =========================================================================================
 * Responsabilidade:
 * - Formatar e aplicar o título da aba do navegador (document.title).
 * - Título padrão (sem mesa conectada): "01V96 - LIVE SAFE" (mesmo do <title> estático).
 * - Com nome da mesa: "01V96 - <nome configurado no servidor>".
 * A escrita do nome em si é centralizada em window.setServerName() (core/globals.js),
 * que delega a atualização do título para cá.
 * =========================================================================================
 */

(function () {
    class PageTitleService {
        constructor() {
            this._brand = '01V96';
            this._defaultTitle = '01V96 - LIVE SAFE';
            this.sync();
        }

        _normalize(name) {
            if (name === null || name === undefined) return '';
            return String(name).trim().replace(/\s+/g, ' ');
        }

        formatTitle(serverName) {
            const name = this._normalize(serverName);
            return name ? `${this._brand} - ${name}` : this._defaultTitle;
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
            const current = (typeof window !== 'undefined') ? window.serverName : null;
            return this.setDeskName(current);
        }
    }

    window.PageTitleService = new PageTitleService();
})();
