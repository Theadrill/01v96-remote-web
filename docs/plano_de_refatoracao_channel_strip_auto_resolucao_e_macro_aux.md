# Plano de Refatoração: Auto-Resolução do ChannelStrip & Migração do Volume Geral

## 1. Visão Geral e Contexto

No processo de migração da arquitetura legada (`public/`) para a arquitetura modular v2 (`public_new/`), diversas telas consumidoras (`main_view.js`, `outs_view.js`, `auxs_sends.js`, `channel_setup_core.js`) passaram a instanciar a classe modular única `ChannelStrip` (`public_new/modules/components/channel_strip.js`).

Este plano consolida a autonomia e auto-resolução do componente `ChannelStrip` (eliminando código duplicado de nomes, cores, títulos e patch) e estabelece a rota para desacoplar e aposentar o código legado de `volume_geral.js`.

---

## 2. Status Atual da Implementação

### ✅ Etapa 1: Métodos Estáticos e Auto-Resolução no `ChannelStrip` (CONCLUÍDO)
- [x] **`ChannelStrip.resolveName(ch, type, fallback)`**:
  - Consulta `window.resolvedNames` ou arrays de estado locais (`channelStates`, `mixesState`, `busesState`, `stInState`, `masterState`).
  - Suporta canais simples (`0..31`), pareados, compostos por vírgula (`"0, 1"` para aux_send), `mix` (36..43), `bus` (44..51), `st_in` (60..67) e `master` (52).
  - Força sempre `.toUpperCase()`.
- [x] **`ChannelStrip.resolveColorBand(ch, type, isPaired)`**:
  - `0..15`: `blue` (Azul Yamaha)
  - `16..31`: `green` (Verde Esmeralda)
  - Pareados (`isPaired: true`): `paired_green` (Verde Neon com borda)
  - MIX (36..43 ou `type: 'mix'`): `amber` (Âmbar/Amarelo Dourado)
  - BUS (44..51 ou `type: 'bus'`): `cyan` (Ciano/Azul Claro)
  - ST IN (60..67 ou `type: 'st_in'`): `st_in` (Azul-petróleo ST IN)
  - MASTER (52 ou `type: 'master'`): `wine` (Vinho/Bordô)
  - AUX SEND (`type: 'aux_send'`): `purple` (Roxo Yamaha)
  - MACRO (`type: 'macro'` / `'macro_aux'`): `macro_silver` (Prata)
- [x] **`ChannelStrip.resolveTitle(ch, type, isPaired, partnerId)`**:
  - Deduz `1`, `1 + 2`, `MIX 1`, `BUS 1`, `ST IN 1`, `MASTER`, `MACRO`, `AUX 1`.
- [x] **`ChannelStrip.resolvePatch(ch, type, isPaired, partnerId)`**:
  - Lê de `window.PatchRegistry` com fallback para `channelStates[ch].patch`.
- [x] **Ciclo de vida `render()`**:
  - Se `chNumber`, `name`, `colorBand` ou `patch` forem omitidos na configuração do strip, são auto-resolvidos no momento da renderização.
- [x] **Bugfix Crítico de Defaults do Construtor:**
  - Corrigido `colorBand: ''` e `chNumber: ''` nos defaults de `Object.assign` da classe `ChannelStrip`. Anteriormente, `colorBand: 'blue'` fazia com que qualquer instância sem `colorBand` explícito ignorasse a auto-resolução e ficasse permanentemente azul.

### ✅ Etapa 2: Limpeza e Simplificação nas Telas Consumidoras (CONCLUÍDO)
- [x] **`public_new/modules/screens/main_view.js`:**
  - Removidas as funções redundantes locais `_getPatchText` e `_getResolvedName`.
  - Configuração dos 32 faders de entrada e do Master PA simplificada para confiar na auto-resolução.
- [x] **`public_new/modules/screens/outs_view.js`:**
  - Removida a função local `_getResolvedName`.
  - Loops de MIX 1-8, BUS 1-8, ST IN 1-4 e Master PA simplificados, omitindo `chNumber`, `name`, `colorBand` e `patch`.
- [x] **`public_new/modules/screens/channel_setup/channel_setup_core.js`:**
  - Em `getChannelMeta(ch)`, utiliza `ChannelStrip.resolveName(ch)`.
  - Em `renderMiniFader(ch)`, removido o bloco de mais de 70 linhas de dedução manual redundante; o strip contextual auto-resolve suas propriedades canônicas.
- [x] **`public_new/modules/screens/auxs_sends.js`:**
  - Ajustada a cor do modo individual de envios para a cor canônica `purple` (`band-purple`).
- [x] **`public_new/styles/components/channel_strip.css`:**
  - Adicionada a classe `.channel-strip-wrapper.mobile-strip.band-purple` para suporte mobile a faders de envios auxiliares.

---

## 3. ✅ Etapa 3: Migração do Volume Geral em `auxs_sends.js` (CONCLUÍDO)

- [x] Substituída a injeção legada de HTML (`getMixVolumeGeralHtml()` e `getAuxVolumeGeralHtml()`) em `public_new/modules/screens/auxs_sends.js` pela instância modular `new ChannelStrip({ type: 'macro_aux', mode: 'macro_aux', ... })`.
- [x] Portadas as operações de Big Nudge em grupo (`_nudgeChannelAuxSends` e `_nudgeMixAuxSends`) com visor de Delta dB reativo (reset automático após 5s, sem delta fantasma quando todos os envios estão zerados) e suporte à roda do mouse nos cards de macro.
- [x] Integrado o botão `ZERAR` (`zerar_sends_click`) com modal de confirmação (`ConfirmModal.show`) tanto para canais individuais (`CH 1..32`) quanto para barramentos `MIX 1..8`, além de bloqueio automático quando o Mix está em modo `FIXED`.
- [x] Garantida limpeza completa da instância (`AuxSendsView.destroyVolumeGeral()`) ao alternar abas ou fechar o modal em `channel_setup_core.js`.

---

## 4. Diretrizes e Regras Críticas do Repositório (AGENTS.md)

1. **NUNCA fazer `git push` sem pedido explícito do usuário.** Mesmo após commits, aguardar sempre o comando expresso.
2. **Build commands:** Usar sempre `cargo check` em vez de `cargo build --release` caso toque em código Rust.
3. **Escopo:** Todas as alterações devem ser feitas em `public_new/` (arquitetura V2 modular) e `docs/`. O diretório `public/` é mantido como referência legada.
4. **Ponto 5 (formatação dB via `rawToDb` interno no strip):** Mantido postergado conforme instrução expressa do usuário.
