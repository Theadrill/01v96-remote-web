# Plano de Implementação — Modo de Auxiliares (`VARIABLE` / `FIXED`), Painel `POSIÇÃO` e Blindagem Completa (v2 + Legado + Rust)

> **Escopo:** `public_new/` (v2 modular), `public/` (paridade crítica), e `server_rust/` (persistência e defaults).
> **Regra de Temas:** 100% aderente ao sistema YAML (`default.yaml` + `theme-engine.js`), zero cores ou estilos inline hardcoded.
> **Polaridade Confirmada em Produção (Yamaha 01V96 real):**
> - `kAUXType/kAUXTypeIndex` (Elemento 55): **`0 = VARIABLE` (padrão)**, **`1 = FIXED`**
> - `kAuxSendPrePoint/kPrePoint` (Elemento 96): mantida a lógica ativa em produção no frontend; envio MIDI corrigido para sempre usar **canal `0`** (parâmetro global da console).

---

## 1. Objetivo

Religar e blindar ponta a ponta o controle de **Modo (`VARIABLE` ↔ `FIXED`)** e **Posição (`GLOBAL`, `PRE-POINT`, `ALL NOMINAL`)** dos barramentos auxiliares (`MIX 1–8`), garantindo:

1. **Acesso Desktop/Tablet:** bloco clicável **`POSIÇÃO`** integrado ao Mini-Fader dos `MIX 1–8` (mesmo padrão visual do bloco `MEDIDORES` do Master).
2. **Acesso Mobile Pequeno (`<= 800px`):** botão **`POSIÇÃO / MODO`** no menu mobile (`renderMobileMenu`) quando dentro de um `MIX` (`channelConfig` para `36..43` ou `techMix`), garantindo acesso mesmo quando `#miniFaderContext` está oculto por media query.
3. **Arquitetura Modular e Reutilizável:** comunicação por métodos públicos no `ChannelStrip`, `ChannelSetupCore` e `AuxSendsView` (sem acoplamento a IDs DOM legados).
4. **Blindagem do Modo `FIXED`:** faders/nudges/PRE-POST travados em todas as visões (MIX, Canal → aba AUX, Volume Geral e Copy/Paste), mantendo sempre ativos o botão **`ON`** e a **navegação** (`header_click` / `name_click` em `aux_send`).

---

## 2. Alterações Planejadas por Camada

### 2.1 Backend Rust (`server_rust`)
- **[server_rust/src/state.rs](file:///H:/PROJETOS/01v96-remote-web/server_rust/src/state.rs):**
  - Ajustar default inicial de `MixBusState.mode` de `1` para **`0` (`VARIABLE`)** para evitar que Mixes iniciem travados em `FIXED` em modo demo ou antes da sincronização MIDI.
  - Em `apply_midi`, persistir `kAuxSendGlobal/kGlobal` (`mix.global = v as u8`) para que o estado do badge `GLOBAL` (`PRE`/`POST`) sobreviva a F5 e seja enviado corretamente a novos clientes no evento `sync`.

### 2.2 Componente Visual Puro (`public_new/modules/components/channel_strip.js` e CSS)
- **[public_new/modules/components/channel_strip.js](file:///H:/PROJETOS/01v96-remote-web/public_new/modules/components/channel_strip.js):**
  - Corrigir o fallback de `mixIdx` no clique de `.feature-position` / `.mobile-btn-posicao` para converter corretamente para índice **0-based** (`0..7`) caso `this.config.mixIdx` não seja informado.
  - Cachear `this.elements.globalBadge` (`.global-badge`) e `this.elements.prepBadge` (`.prep-badge`) em `_cacheElements()` e adicionar o método público reutilizável:
    ```js
    setPositionBadges(globalLabel, prePointLabel)
    ```
  - Em `_bindEvents()`, permitir `header_click` e `name_click` em strips `type === 'aux_send'` mesmo quando `cfg.isDisabled === true` (ou via opção explícita `allowNavigationWhenDisabled`), para que o técnico continue podendo clicar em `AUX X` na aba AUX de um canal e ir direto ao `MIX X` para destravá-lo.
- **[public_new/styles/components/channel_strip.css](file:///H:/PROJETOS/01v96-remote-web/public_new/styles/components/channel_strip.css):**
  - Estender a regra `.channel-strip-wrapper.is-disabled` para cobrir também os elementos do card `VOLUME GERAL` (`macro_aux`): `.desk-macro-feature-zone`, `.mobile-macro-feature-zone`, `.mobile-macro-fader-core`, `.macro-reset-container`, `.mobile-macro-reset-container`, usando exclusivamente `var(--strip-disabled-opacity, 0.45)` e `var(--strip-disabled-filter, grayscale(80%))`.
  - Garantir `cursor: pointer` no cabeçalho/nome de `aux_send` quando `is-disabled` (para indicar que o atalho para o MIX continua clicável).

### 2.3 Orquestrador do Modal de Canal (`public_new/modules/screens/channel_setup/channel_setup_core.js`)
- Em `renderMiniFader(ch)`, quando `isMix` (`ch >= 36 && ch <= 43`):
  - Passar `hasPositionPanel: true`, `mixIdx: mIdx`, `positionGlobal: getMixBusGlobalLabel(mIdx)` e `positionPrePoint: getMixBusPrePointLabel(mIdx)` para `new ChannelStrip(...)`.
- Expor método público `updateMiniPositionBadges(mixIdx)` que verifica se o Mini-Fader ativo corresponde a `36 + mixIdx` e chama `_miniStripInstance.setPositionBadges(...)`.

### 2.4 Controlador de Auxiliares (`public_new/modules/screens/auxs_sends.js`)
- Ajustar default de `getMixBusMode(mixIdx)` de `1` para **`0` (`VARIABLE`)** (e também em `public_new/modules/core/globals.js`).
- Em `setMixBusPrePoint(mixIdx, val)`:
  - Atualizar `auxSendPrePoint` em todos os 8 `mixesState` localmente e emitir `socket.emit('control', { type: 'kAuxSendPrePoint/kPrePoint', channel: 0, value: val })` (sempre **canal `0`**, conforme protocolo global da 01V96).
- Em `updateAuxPositionBadgeUI(mixIdx)`:
  - Delegar para `ChannelSetupCore.updateMiniPositionBadges(mixIdx)` (com fallback legado para `#aux-global-badge-*` / `#aux-prepoint-badge-*`).
- Na renderização do **Modo 2 (Envios do Canal, `CH 1–32`)**:
  - Para cada `a` de `1` a `8`, verificar `var isAuxFixed = (getMixBusMode(a - 1) === 1);`.
  - Passar `isDisabled: isAuxFixed` (e classe `aux-mode-fixed` se aplicável) ao `ChannelStrip` de `AUX a`, mantendo `ON`, `header_click` e `name_click` funcionais.
- Em `_nudgeChannelAuxSends(ch, dir, stepDb)` e `_zeroChannelAuxSends(ch)` (card `AUX GERAL`):
  - Pular qualquer `auxIdx` cujo Mix esteja em modo `FIXED` (`getMixBusMode(auxIdx - 1) === 1`), garantindo que o `AUX GERAL` não altere nem zere envios de barramentos travados.

### 2.5 Menu Mobile (`public_new/modules/components/sidebar.js` e `public/modules/sidebar.js`)
- Em `renderMobileMenu(mode)`:
  - No `case 'channelConfig'`: quando `activeConfigChannel >= 36 && activeConfigChannel <= 43`, incluir botão **`POSIÇÃO / MODO`** chamando `openAuxConfigModal(activeConfigChannel - 36)` usando classes já tematizadas do menu mobile (mesmo padrão de `MEDIDORES`).
  - No `case 'techMix'`: incluir botão **`POSIÇÃO / MODO`** chamando `openAuxConfigModal((activeMix || 1) - 1)`.

### 2.6 Sincronização em Tempo Real (`public_new/modules/services/socket.js` e `public/modules/socket.js`)
- Corrigir o `console.log` de `kAUXType/kAUXTypeIndex` para exibir `d.value === 0 ? 'Variable' : 'Fixed'`.
- **Evitar cross-talk no modal aberto:** em `kAuxSendGlobal/kGlobal` e `kAUXType/kAUXTypeIndex`, só chamar `updateAuxConfigModalUI(d.channel)` se `#auxConfigModal` estiver visível **e** `window._auxConfigMixIdx === d.channel`.
- **Re-render na aba AUX do Canal:** ao receber `kAUXType/kAUXTypeIndex`, re-renderizar `renderAuxs(activeConfigChannel)` tanto quando `activeConfigChannel === 36 + d.channel` (tela do MIX) quanto quando `activeConfigChannel >= 0 && activeConfigChannel <= 31` (aba AUX de um canal).
- **No `socket.on('sync', ...)` completo:** após atualizar `mixesState`, atualizar `updateAuxPositionBadgeUI(i)` para todos os mixes e atualizar `updateAuxConfigModalUI(window._auxConfigMixIdx)` se `#auxConfigModal` estiver aberto.

### 2.7 Copy/Paste (`public_new/modules/services/copy_paste.js`)
- Em `executePasteSendsOnFaders` e `executePasteInputChannelAuxSends`:
  - Substituir as atualizações DOM legadas (`getElementById('aux_f_ch_...')`, `aux_on_ch_...`, `aux_f_...`, `aux_on_...`) por chamadas reativas a `updateAuxFromSocket(...)`.
  - Respeitar o modo `FIXED` do barramento de destino: se o Mix destino estiver em `FIXED`, não emitir `Level` (ou avisar claramente), preservando apenas `On` e `Pre`.

### 2.8 Paridade no Legado (`public/`)
- `public/modules/globals.js` e `public/modules/auxs_sends.js`: default `0` (`VARIABLE`), `setMixBusPrePoint` enviando `channel: 0`, proteção `FIXED` no Modo 2 (`CH 1–32`).
- `public/modules/socket.js`: proteção de cross-talk no modal, log correto e re-render em `CH 1–32` e `sync`.
- `public/modules/sidebar.js`: botão **`POSIÇÃO / MODO`** no `renderMobileMenu` para `MIX` e `techMix`.

---

## 3. Validação Planejada

1. `node --check` em todos os arquivos JS modificados (`public_new/` e `public/`).
2. `cargo check` no workspace Rust (`server_rust`).
3. Checklist de testes manuais em `/new` (Desktop, Mobile `> 800px` e Mobile `<= 800px`) e `/` (legado):
   - Abrir `MIX 1–8` → clicar em `POSIÇÃO` no Mini-Fader → alternar `VARIABLE ↔ FIXED` (com `ConfirmModal`) → confirmar travamento/destravamento dos 32 canais e do `VOLUME GERAL` mantendo `ON` ativo.
   - Abrir `CH 1–32` → aba `AUX` → confirmar que `AUX X` de um Mix `FIXED` fica visualmente travado, mantém `ON` clicável, continua permitindo clicar no título/nome para abrir o `MIX X`, e é ignorado pelo `AUX GERAL` e `ZERAR`.
   - Em celular `<= 800px` dentro de um `MIX`, abrir o menu mobile e acionar `POSIÇÃO / MODO`.
   - Alterar `GLOBAL` e `PRE-POINT`, dar F5 e confirmar persistência dos badges.
