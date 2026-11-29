# Plano de Implementação — Modo de Auxiliares (`VARIABLE` / `FIXED`), Painel `POSIÇÃO` e Blindagem Completa (v2 + Legado + Rust)

> **Escopo:** `public_new/` (v2 modular), `public/` (paridade crítica) e `server_rust/` (parser MIDI, persistência e defaults).
> **Status do Plano:** Revisado e blindado após **3 rodadas completas de auditoria** (10 min de revisão ponta a ponta cobrindo MIDI/Rust, telas v2, legado, Copy/Paste, Lock, temas YAML, pares estéreo e ciclo de vida).
> **Regra de Temas:** 100% aderente ao sistema YAML (`default.yaml` + `theme-engine.js`), zero cores ou estilos inline hardcoded.
> **Polaridade Confirmada em Produção (Yamaha 01V96 real):**
> - `kAUXType/kAUXTypeIndex` (Elemento 55, Section 127 / Group 1): **`0 = VARIABLE` (padrão)**, **`1 = FIXED`**
> - `kAuxSendPrePoint/kPrePoint` (Elemento 96, Section 127 / Group 1): mantida a polaridade ativa em produção no frontend; envio MIDI normalizado para sempre usar **canal `0`** (parâmetro global da console, espelhado nos 8 mixes).

---

## 1. Objetivo

Religar e blindar ponta a ponta o controle de **Modo (`VARIABLE` ↔ `FIXED`)** e **Posição (`GLOBAL`, `PRE-POINT`, `ALL NOMINAL`)** dos barramentos auxiliares (`MIX 1–8`), garantindo:

1. **Acesso Desktop/Tablet:** bloco clicável **`POSIÇÃO`** integrado ao Mini-Fader dos `MIX 1–8` (mesmo padrão visual do bloco `MEDIDORES` do Master) e botão **`POSIÇÃO / MODO`** no dock do Modo Técnico Mix (`techMix`).
2. **Acesso Mobile Pequeno (`<= 800px`):** botão **`POSIÇÃO / MODO`** no menu mobile (`renderMobileMenu`) quando dentro de um `MIX` (`channelConfig` para `36..43` ou `techMix`), garantindo acesso mesmo quando `#miniFaderContext` está oculto por media query.
3. **Arquitetura Modular e Reutilizável:** comunicação por métodos públicos no `ChannelStrip`, `ChannelSetupCore` e `AuxSendsView` (sem acoplamento a IDs DOM legados nem vazamento de instâncias/timers).
4. **Blindagem Total do Modo `FIXED`:** faders, nudges, wheel, PRE/POST, Volume Geral e Copy/Paste travados em **todas** as visões (`MIX`, `Canal → aba AUX`, `Modo Músico`, `Modo Técnico Mix` e `Copiar/Colar Canal Completo`), mantendo sempre ativos o botão **`ON`** e a **navegação** (`header_click` / `name_click` em `aux_send`).

---

## 2. Alterações Planejadas por Camada

### 2.1 Backend Rust (`server_rust`)
- **[server_rust/src/midi/protocol.rs](file:///H:/PROJETOS/01v96-remote-web/server_rust/src/midi/protocol.rs):**
  - Restringir os parsers de `element == 55` (`kAUXType/kAUXTypeIndex`) e `element == 96` (`kAuxSendPrePoint/kPrePoint`) explicitamente para **`section == 127 && group == 1`**, eliminando a colisão com comandos de outras seções (como `kGlobalPasteBus` `[13, 4, 96, 0]`).
- **[server_rust/src/state.rs](file:///H:/PROJETOS/01v96-remote-web/server_rust/src/state.rs):**
  - Ajustar default inicial de `MixBusState.mode` de `1` para **`0` (`VARIABLE`)** para evitar que Mixes iniciem travados em `FIXED` em modo demo ou antes da sincronização MIDI.
  - Em `apply_midi`:
    - Normalizar `channel` (`36..=43` → `channel - 36`) em `kAUXType/kAUXTypeIndex` e `kAuxSendGlobal/kGlobal`.
    - Persistir `kAuxSendGlobal/kGlobal` (`mix.global = v as u8`) para sobreviver a F5 e novos clientes.
    - Quando `mix.paired` estiver ativo em `kAUXType/kAUXTypeIndex`, propagar `mode` para o canal parceiro do par estéreo.

### 2.2 Componente Visual Puro (`public_new/modules/components/channel_strip.js` e CSS)
- **[public_new/modules/components/channel_strip.js](file:///H:/PROJETOS/01v96-remote-web/public_new/modules/components/channel_strip.js):**
  - Corrigir a resolução de `mixIdx` no clique de `.feature-position` / `.mobile-btn-posicao` (ordem segura):
    1. `this.config.mixIdx` (se número válido `0..7`);
    2. Derivação de `this.config.evtCh` (`36..43` → `evtCh - 36`; `'m0'..'m7'` → `parseInt(evtCh.slice(1), 10)`);
    3. Último fallback: primeiro número de `chNumber` via `match(/\d+/)` menos `1` (nunca `.replace(/\D/g, '')`, que transformava `"MIX 1 + 2"` em `12` → `11`).
  - Corrigir `mix_paired`: excluir `'mix_paired'` de `hasPan` (eliminando Dual Pan fantasma no Mini-Fader de MIX pareado) e incluir `'mix_paired'` em `isOut` nos passos de nudge.
  - Cachear `this.elements.globalBadge` (`.global-badge`) e `this.elements.prepBadge` (`.prep-badge`) em `_cacheElements()` e adicionar o método público reutilizável:
    ```js
    setPositionBadges(globalLabel, prePointLabel)
    ```
    (atualizando `this.config.positionGlobal` / `this.config.positionPrePoint` e checando nulidade dos elementos para compatibilidade com mobile).
  - Em `_bindEvents()`:
    - Permitir `header_click` e `name_click` em strips `type === 'aux_send'` mesmo quando `cfg.isDisabled === true`, para que o técnico continue podendo clicar em `AUX X` na aba AUX de um canal e ir direto ao `MIX X` para destravá-lo.
    - Evitar duplo disparo de confirmação no botão `ZERAR` (só chamar `window.confirmZeroSends` se não houver callback `zerar_sends_click`).
  - Blindar `initUI` e `_applyNudgeStep` para `musicianMode` e `technicianMixMode` quando `getMixBusMode(activeMix - 1) === 1` (travando faders/nudges e mantendo `ON` ativo).
- **[public_new/styles/components/channel_strip.css](file:///H:/PROJETOS/01v96-remote-web/public_new/styles/components/channel_strip.css):**
  - Estender `.channel-strip-wrapper.is-disabled` (usando exclusivamente `var(--strip-disabled-opacity, 0.45)` e `var(--strip-disabled-filter, grayscale(80%))`):
    - Opacidade/grayscale nos elementos de `VOLUME GERAL` (`macro_aux`): `.desk-macro-feature-zone`, `.mobile-macro-feature-zone`, `.mobile-macro-fader-core`, `.macro-reset-container`, `.mobile-macro-reset-container`.
    - `pointer-events: none !important; cursor: not-allowed !important;` nos botões `.desk-big-nudge`, `.mobile-big-nudge`, `.btn-zerar-sends`, `.mobile-btn-zerar`.
    - Corrigir o seletor `.mobile-footer-patch` (inexistente) para `.mobile-patch-readout`.
    - Aplicar `cursor: pointer` no cabeçalho/nome **restrito** a `.channel-strip-wrapper.is-disabled[data-type="aux_send"]`.
  - Incluir `.mobile-btn-posicao` e `.mobile-btn-pre` no `@media` compacto para telas de altura reduzida (iPhone SE / mobile landscape).
- **Temas YAML no `#auxConfigModal` (`public_new/style.css`):**
  - Usar fallbacks com variáveis CSS já existentes do tema (`var(--csetup-modal-bg, ...)`, `var(--csetup-modal-border, ...)`, `var(--strip-position-title-color, ...)`) em vez de cores hardcoded.

### 2.3 Orquestrador do Modal de Canal (`public_new/modules/screens/channel_setup/channel_setup_core.js`)
- Em `renderMiniFader(ch)`, quando `isMix` (`ch >= 36 && ch <= 43`):
  - Passar `hasPositionPanel: true`, `mixIdx: mIdx`, `positionGlobal: getMixBusGlobalLabel(mIdx)` e `positionPrePoint: getMixBusPrePointLabel(mIdx)` para `new ChannelStrip(...)`.
  - Corrigir cálculo de `partnerId` para respeitar paridade (`mIdx % 2 === 0 ? ch + 1 : ch - 1`).
- Expor `updateMiniPositionBadges(mixIdx)` delegando para `_miniStripInstance.setPositionBadges(...)`.
- Em `changeChannel(delta)`:
  - Estender o skip de canal ímpar pareado também para `MIX` (`36..43`, via `mixesState`) e `BUS` (`44..51`, via `busesState`).
  - Fechar `#auxConfigModal` (`closeAuxConfigModal()`) ao trocar de canal.
- Em `switchTab()` e `close()`:
  - Chamar `AuxSendsView.destroy()` (limpando todas as instâncias de `_strips` + `_vgStrip` e evitando vazamento de timers) e, em `close()`, chamar `closeAuxConfigModal()` para nunca deixar o modal órfão.

### 2.4 Controlador de Auxiliares (`public_new/modules/screens/auxs_sends.js`) e `core/events.js` / `volume_geral.js`
- Inicializar `window._auxConfigMixIdx = 0;` no topo do arquivo e ajustar default de `getMixBusMode(mixIdx)` de `1` para **`0` (`VARIABLE`)** (e em `public_new/modules/core/globals.js`).
- Criar `AuxSendsView.destroy()` chamando `.destroy()` em todos os itens de `_strips`, `destroyVolumeGeral()`, limpando `_strips = {}` e `_activeChannel = null`; invocá-lo no início de `render()`.
- **Guarda `activeConfigTab === 'aux'` obrigatória** antes de qualquer chamada a `renderAuxs(ch)` em `handleMixBusMode`, `handleMixBusGlobal`, `handleMixBusPrePoint` e `handleAllNominal` (evitando sobrescrever as abas EQ/DYN/INSERTS/ROUTING).
- **Guarda `appReady`** antes de emitir `socket.emit('control', ...)` em `setMixBusMode`, `setMixBusGlobal`, `setMixBusPrePoint`, `setAuxPre`, `nudgeAuxLevel` e callbacks do `AuxSendsView`.
- **Guarda defensiva `FIXED`** em `_zeroMixAuxSends`, `_confirmZeroMixAuxSends`, `nudgeAuxLevel`, `setAuxPre` e callbacks `fader_change` (Modo 1 e Modo 2), além de `public_new/modules/core/events.js` (`nudgeFader`, `commitFaderChange`, `handleWheelFader`) e `public_new/modules/components/volume_geral.js` (para `musicianMode` / `technicianMixMode`).
- **Normalização de pares estéreo:**
  - Em `_nudgeMixAuxSends`, `_zeroMixAuxSends`, `handleMixBusGlobal` e `handleAllNominal`, pular canais ímpares pareados (`if (s.paired && i % 2 !== 0) continue`) para não duplicar comandos MIDI.
  - Em `updateAuxFromSocket`, mapear updates vindos de canal ímpar pareado para o strip do canal par (`ch - 1`).
  - Em `setMixBusMode` / `handleMixBusMode`, normalizar `mixIdx` para o par (`mixIdx & ~1`) quando `mixesState[mixIdx]?.paired` for `true`, propagando `auxTypeMode` para ambos os índices.
- Em `setMixBusPrePoint(mixIdx, val)`:
  - Atualizar `auxSendPrePoint` nos 8 `mixesState` localmente e emitir sempre no **canal `0`**.
- Em `openAuxConfigModal(mixIdx)`:
  - Validar `Number.isInteger(mixIdx) && mixIdx >= 0 && mixIdx <= 7`, e checar `typeof ConfirmModal !== 'undefined'` antes de chamar `ConfirmModal.show(...)`.
- Em `updateAuxPositionBadgeUI(mixIdx)`:
  - Delegar para `ChannelSetupCore.updateMiniPositionBadges(mixIdx)` (com fallback legado).
- Corrigir `AuxSendsView.updateName(ch, name)`:
  - Alterar a condição impossível `else if (_activeChannel === ch)` para `else if (_activeChannel >= 0 && _activeChannel <= 31)` para atualizar o nome do strip `AUX X` ao renomear um MIX.
- **Modo 2 (Envios do Canal, `CH 1–32`):**
  - Para cada `a` de `1` a `8`, passar `isDisabled: (getMixBusMode(a - 1) === 1)` ao `ChannelStrip` de `AUX a` (mantendo `ON`, `header_click` e `name_click` funcionais).
  - Em `_nudgeChannelAuxSends` e `_zeroChannelAuxSends`, pular Mixes em `FIXED`; desabilitar o card `AUX GERAL` se todos os 8 Mixes estiverem em `FIXED`; e avisar no `ConfirmModal` de `ZERAR` quando houver Mixes `FIXED` preservados.

### 2.5 Sidebar, Menu Mobile e Tecla `ESC` (`public_new/modules/components/sidebar.js` e `public/modules/sidebar.js`)
- Em `renderDock('techMix')` (Desktop/Tablet) e `renderMobileMenu('techMix')`:
  - Incluir botão **`POSIÇÃO / MODO`** chamando `openAuxConfigModal((activeMix || 1) - 1)` usando classes já tematizadas.
  - Revisar/limpar os botões mortos de `switchTab(...)` no `case 'techMix'` do `renderMobileMenu`.
- Em `renderMobileMenu('channelConfig')`:
  - Quando `activeConfigChannel >= 36 && activeConfigChannel <= 43`, incluir botão **`POSIÇÃO / MODO`** chamando `openAuxConfigModal(activeConfigChannel - 36)`.
  - Bloquear `COPIAR`/`COLAR` na aba `AUX` quando `activeConfigChannel >= 44` (coerente com `auxs_sends.js` que exibe *"Sends Não Disponíveis"* para `ST IN` / `BUS` / `MASTER`).
- Em `getTopmostVisibleModal()` (handler da tecla `ESC`):
  - Verificar se `.confirm-modal-overlay.confirm-modal-visible` está aberto (ignorando o `ESC` do `sidebar.js` enquanto o `ConfirmModal` estiver ativo, impedindo que `#auxConfigModal` feche por trás da confirmação).

### 2.6 Sincronização em Tempo Real (`public_new/modules/services/socket.js` e `public/modules/socket.js`)
- Corrigir os `console.log` de `kAUXType/kAUXTypeIndex` (`d.value === 0 ? 'Variable' : 'Fixed'`) e `kAuxSendPrePoint/kPrePoint` (`PRE ON / POST ON`).
- **Proteção contra cross-talk no modal aberto:** em `kAuxSendGlobal/kGlobal`, `kAUXType/kAUXTypeIndex` e `kAuxSendPrePoint/kPrePoint`, só chamar `updateAuxConfigModalUI(...)` se `#auxConfigModal` estiver visível **e** (nos dois primeiros) `window._auxConfigMixIdx === d.channel`.
- **Re-render completo ao mudar `kAUXType/kAUXTypeIndex`:**
  - Se `activeConfigTab === 'aux'` e `activeConfigChannel` for `36 + d.channel` **ou** `0..31` → chamar `renderAuxs(activeConfigChannel)`.
  - Se `(musicianMode || technicianMixMode)` e `(activeMix - 1) === d.channel` → chamar `initUI()`.
- **No `socket.on('sync', ...)` completo (boot, reconexão, troca de cena):**
  - Reconciliar `mixesState[i].auxGlobal` a partir dos `aux{i+1}Pre` sincronizados dos canais (evitando badge `GLOBAL` desatualizado após troca de cena na mesa física).
  - Atualizar `updateAuxPositionBadgeUI(i)` para todos os mixes, atualizar `updateAuxConfigModalUI(window._auxConfigMixIdx)` se `#auxConfigModal` estiver visível, e re-renderizar `renderAuxs(activeConfigChannel)` se `chConfigModal` já estiver aberto na aba `aux`.

### 2.7 Copy/Paste (`public_new/modules/services/copy_paste.js` e `public/modules/copy_paste.js`)
- Nas **3 funções de paste** (`executePasteSendsOnFaders`, `executePasteInputChannelAuxSends` e **`executePasteFullChannel`**):
  - Checar `getMixBusMode(mixIdx) === 1` **antes** de mutar `state` e antes de enfileirar comandos.
  - Em destino `FIXED`: colar **apenas `On`** (pular `Level` e `Pre`, mantendo 100% de coerência com a Seção 1.4) e avisar o operador no feedback.
  - Pular canais ímpares pareados em `executePasteSendsOnFaders`.
  - No `public_new/`, trocar as atualizações DOM legadas (`getElementById('aux_f_ch_...')`, etc.) por `updateAuxFromSocket(...)`.
  - Alinhar `validateTarget` da aba `AUX` para não aceitar `ST IN (60..67)` enquanto `auxs_sends.js` bloquear `ch >= 44`.

### 2.8 `ChannelLock` e `OutsView` (`public_new/modules/services/channel_lock.js` e `outs_view.js`)
- Em `updateLockedChannelsUI()`: não confundir strips de send (`data-ch="0, 1"`) com o canal principal `CH1`, e garantir que o overlay de lock nunca bloqueie `.feature-position` / `.mobile-btn-posicao` no Mini-Fader.
- Exportar `getStrip` em `OutsView` para restaurar a sincronização de lock nos cards de MIX/BUS.

### 2.9 Paridade no Legado (`public/`)
- `public/modules/globals.js` e `public/modules/auxs_sends.js`: default `0` (`VARIABLE`), guarda `activeConfigTab === 'aux'` antes de `renderAuxs`, guarda JS de `FIXED` em `auxWheelInput`, `nudgeAuxLevel`, `auxLevelInput`, `handleAuxPreToggle` e `setAuxPre`, `setMixBusPrePoint` enviando `channel: 0`, e proteção `FIXED` no Modo 2 (`CH 1–32`).
- `public/modules/volume_geral.js`: guarda `FIXED` nas funções de nudge/zerar.
- `public/modules/copy_paste.js`: mesma proteção `FIXED` nas 3 funções de paste (incluindo `executePasteFullChannel`).
- `public/modules/socket.js`: proteção de cross-talk no modal, logs corretos, re-render em `CH 1–32` / `musicianMode` / `techMix` e atualização no `sync`.
- `public/modules/sidebar.js`: botão **`POSIÇÃO / MODO`** no `renderMobileMenu` para `MIX` e `techMix`, e fix do `ESC` com `ConfirmModal`.
- `public/style.css`: garantir regras `.aux-mode-fixed` completas para Modo 1 e Modo 2.

---

## 3. Validação Planejada

1. `node --check` em todos os arquivos JS modificados (`public_new/` e `public/`).
2. `cargo check` no workspace Rust (`server_rust`).
3. Checklist de testes manuais em `/new` (Desktop, Mobile `> 800px`, Mobile `<= 800px` e `techMix`/`musicianMode`) e `/` (legado):
   - Abrir `MIX 1–8` (mono e pareado `MIX 1+2`) → clicar em `POSIÇÃO` no Mini-Fader (inclusive estando na aba **EQ**) → alternar `VARIABLE ↔ FIXED` e confirmar que não atropela a aba EQ.
   - Na aba **AUX** de um `MIX` em `FIXED`: confirmar travamento dos 32 canais e do `VOLUME GERAL`, mantendo `ON` ativo; apertar `ESC` com `ConfirmModal` aberto e validar que fecha só a confirmação.
   - Na aba **AUX** de um `CH 1–32`: confirmar que `AUX X` de um Mix `FIXED` fica travado, mantém `ON` e o clique no título/nome (atalho pro `MIX X`) funcionando, e é ignorado pelo `AUX GERAL`, `ZERAR` e `Copy/Paste` (incluindo `Colar Canal Completo`).
   - Em celular `<= 800px` dentro de um `MIX` ou em `techMix`: abrir o menu mobile e acionar **`POSIÇÃO / MODO`**.
   - Alterar `GLOBAL` e `PRE-POINT`, dar F5 e trocar cena para validar persistência e reconciliação dos badges.
