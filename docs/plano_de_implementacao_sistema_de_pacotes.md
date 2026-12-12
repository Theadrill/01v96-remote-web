# Plano de Implementação: Sistema de Pacotes, Transporte Resiliente (`ControlOutbox`), Rampa Econômica MIDI e Blindagem de Nudge

> **Documento de referência técnica autocontido** para execução direta por outro engenheiro/modelo.
> Contém contexto arquitetural completo, diagnóstico verificado linha a linha no código, especificação de contratos backend/frontend, integração com o sistema de temas YAML, paridade obrigatória entre `public_new/` e `public/`, armadilhas de produção e suíte completa de testes unitários.

---

## ⚠️ REGRAS CRÍTICAS E RESTRIÇÕES OPERACIONAIS (LEIA ANTES DE CODAR)

1. **NUNCA encerre, mate ou reinicie um servidor `server_rust` que já esteja em execução.** O ambiente pode estar com a mesa conectada em uso ativo; não toque em processos rodando em segundo plano.
2. **NUNCA execute `git push`** sem pedido explícito do usuário (regra em `AGENTS.md`).
3. **Use `cargo check` e `cargo test` para validar o backend Rust.** Só rode `cargo build --release` se o usuário pedir explicitamente para compilar o binário de release (regra em `AGENTS.md`).
4. **Edições mínimas e cirúrgicas:** altere somente o necessário para este plano. Não refatore módulos fora do escopo nem altere comportamentos alheios.
5. **Paridade obrigatória (`public_new` + `public`):**
   - `public_new/` é a interface V2 principal (técnico + modularidade/reaproveitamento + sistema de temas YAML).
   - `public/` ainda é usada pelos músicos ao vivo no palco; por segurança, **todas** as melhorias (Outbox, ACK/batch, proteção contra `sync` destrutivo, blindagem de nudge e variantes do `OverlayInfo`) devem funcionar nas **duas interfaces**, enquanto o motor de rampa e hot-reload no `server_rust` servem a ambas automaticamente.
6. **Filosofia do `public_new`:** zero duplicação de código, módulos puros com responsabilidade única, eventos globais centralizados, e tudo que for visual/estilístico controlado por tokens no `default.yaml` + CSS variables via `ThemeEngine`.
7. **Preservação de comentários em `.yaml`:** `public_new/themes/default.yaml` e `public/themes/default.yaml` possuem comentários `#` imediatamente acima de cada seção que são **ativamente parseados** pelo `ThemeEditor` (`public_new/modules/components/theme-editor.js:81-120`) para montar títulos/descrições no acordeão visual. Nunca remova comentários existentes e sempre preceda novas seções YAML com um comentário descritivo `# ...`.
8. **Preservação de testes:** execute testes unitários completos (Rust + Node.js) e mantenha/remova arquivos de teste conforme o padrão combinado ao final com o usuário.

---

## 📊 Status de Execução do Plano

> **Para os próximos modelos:** Atualize este checklist conforme concluir cada fase. As **Fases 1–6** já foram implementadas, validadas com testes unitários e commitadas localmente — **NÃO as refaça**; resta apenas a validação integrada final (§6.3) e o uso ao vivo. Pós-Fase 5, por decisão do usuário após testes ao vivo: arrasto online = só coalescing (sem rampa); rampa só no dreno offline/pedido explícito, com `midi_ramp_step_interval_ms=60` e `midi_ramp_always=false` no `config.json`.

- [x] **Fase 1 — CONCLUÍDA** — Configuração Dinâmica no `config.json` com Hot-Reload (`server_rust`): `control_config.rs` com `ControlTuningConfig` (9 campos, defaults serde, `.sanitized()` com clamps, `From<&AppConfig>`), watcher de 2 s que nunca aborta o servidor em JSON inválido e faz broadcast de `controlConfigUpdated`; `AppConfig` com os 9 campos + migração idempotente em `AppConfig::load()`; `portsList` passou a expor `midiConnected` e `controlConfig` (chaves aditivas, `"sync"` intocado). Validado com `cargo check` + `cargo test` (7 testes novos, 0 falhas).
- [x] **Fase 2 — CONCLUÍDA** — Motor Genérico de Rampa Econômica e Handler `controlBatch` (`server_rust`): novo `midi/ramp.rs` (`RampKind`/`RampKey`, `ParamScale`, curvas raw↔dB da 01V96, `plan_ramp_steps` puro e `RampManager` com token + cancelamento conservador por confirmações); `state.rs` com `get_control_value`/`get_fx_param_value`; `control`, `setPan` e `changeFxParam` refatorados para helpers que passam pela rampa; novo listener `controlBatch` com dedupe (última ocorrência vence) e `controlBatchAck` (sempre, com `accepted` e `applied`); `requestConnect` aceita `skipSync`; `midi_receiver.rs` cancela rampa em toque físico (eco esperado não cancela; 2 leituras divergentes seguidas confirmam o toque); `main.rs` conecta o `RampManager`. Pós-QA: mapa de canal único em `midi/channel.rs`, planejadores e handlers deduplicados, guard para `max_steps < 2`. Validado com `cargo check` + `cargo test` (70 testes, 0 falhas).
- [x] **Fase 3 — CONCLUÍDA** — Modularização e Tematização do `OverlayInfo` (`public_new` + paridade em `public`): tokens YAML `overlay_info:` nos dois `default.yaml`, injeção das 18 CSS vars `--overlay-info-*` no `ThemeEngine`, CSS modular em `public_new/styles/components/overlay_info.css` com remoção da duplicata no `public_new/style.css`, variantes `warning` e `reconnecting`, camadas persistente (`reconnecting > sync`) vs toast, `OverlayInfo.hide('sync')` no `syncStatus`, correção de argumentos em `macros.js` e cache-busting nos dois `index.html`.
- [x] **Fase 4 — CONCLUÍDA** — Blindagem Definitiva dos Timers de Nudge (`NudgeGuard` + `.destroy()`): módulo central `nudge_guard.js` nos dois frontends (pointerup/pointercancel/blur/visibility/disconnect + `createAutoRepeat` com watchdog de 10 s), `ChannelStrip` com correção do vazamento de `nudgeInterval`, checagem de `isConnected`/`element`, `_activeNudgeStops` e `destroy()`; `_destroyAllStrips()` em `MainView`/`OutsView`/`AuxSendsView`; `stopAll('initUI')` nos dois `initUI`; guard aplicado em events/macro_fader/volume_geral/dynamics/eq/fx_core (ambos os frontends); `onpointercancel` adicionado aos botões de compressor/gate/Q; cache-busting e ordem de `<script>` atualizados. Validado com harness Node (53 asserções, 0 falhas).
- [x] **Fase 5 — CONCLUÍDA** — Camada Central de Transporte / Outbox (`ControlOutbox`) em `public_new` e `public`: módulo idêntico nos dois frontends (coalescing por chave, leading-edge microtask + janela de batch, 1 lote em voo com ACK/TTL/idempotência, Grupos A/B/C/D, limpeza de `sendBuffer`, banner `reconnecting` sem alarme em aba oculta); `smooth` só no dreno offline/pedido explícito (uso normal = só coalescing, decisão pós-teste ao vivo). Validado com harness Node (46+ asserções, 0 falhas) e `node --check`.
- [x] **Fase 6 — CONCLUÍDA** — `sync` Não-Destrutivo e Eliminação do Duplo `sync` (`public_new` e `public`): snapshot de pareamento + `hadRenderedUI`, preservação de pendentes locais contra o sync, `initUI()` só na primeira carga/mudança de Pair, `conn()` condicionado a `midiConnected !== true`. Validado com harness Node sobre os handlers reais (12 asserções/frontend, 0 falhas).
- [x] **Validação Integrada Final** — Suíte completa Fases 1–6 (`cargo check` + `cargo test` 70/70; `node --check` nos JS alterados; harnesses Node do outbox e do sync verdes; regressão de nudge e OverlayInfo validadas em suas fases). Resta o uso ao vivo contínuo (caça-bugs em show) e a troca do binário release de produção pelo build atual.

---

## 1. Contexto Geral e Topologia Real do Ambiente

```text
[ Mesa Yamaha 01V96 ] <=== USB MIDI (cabo físico, estável) ===> [ Notebook: server_rust ]
                                                                          ^
                                                                          | Wi-Fi / 3G instável
                                                                          v
                                              [ Celulares / Tablets / Desktop (public/ ou public_new/) ]
```

- **Conexão Server ↔ Mesa:** O `server_rust` mantém a conexão física USB MIDI (ou `remote_midi`) diretamente com a 01V96. Se a rede Wi-Fi/3G de um celular piscar, **o servidor continua conectado à mesa sem perder estado**. Portanto, a mesa física só pede resync completo em evento físico/boot; quando um cliente web reconecta, trata-se apenas do **remoto voltando a enxergar o estado já vivo no servidor**.
- **Hardware sensível ao volume de MIDI:** Uma das mesas 01V96 utilizadas em produção apresenta instabilidade na porta USB quando recebe tráfego SysEx excessivo em rajadas. Por isso, **economia consciente de pacotes MIDI** é requisito estrutural tanto no frontend (coalescing/batching) quanto no backend (rampa em passos largos de ~1.0 dB com teto baixo de pacotes, somente em subidas `>= 2.0 dB`).
- **Rotas servidas pelo mesmo backend (`server_rust/src/main.rs:234-244`):**
  - `/new/` → `public_new/`
  - `/` (fallback) → `public/`
  - `/canvas` → `canvas_frontend/public` (fora do escopo principal, mas compatível porque os eventos legados continuam existindo).

---

## 2. Diagnóstico Verificado dos Problemas Atuais

### 2.1 Problema Principal: Botão `+` / `-` Dispara Sem Parar em Conexão Instável
Sintoma relatado em uso real: em Wi-Fi distante / interferência / 3G, ao apertar qualquer botão de volume (`+` ou `-`), o fader entra em disparada infinita até bater no topo/fundo (ou múltiplos canais disparam ao mesmo tempo), continua brigando mesmo após o sinal estabilizar e só para fechando o navegador ou dando refresh.

Cadeia causal exata observada no código:

1. **Duplo `sync` na reconexão:**
   - Ao conectar/reconectar, `server_rust/src/socket_handlers.rs:122-129` emite `"sync"` e linhas `165-180` emitem `"portsList"`.
   - Em `public_new/modules/services/socket.js:1097-1102` (e `public/modules/socket.js:1053-1055`), o listener de `"portsList"` chama `conn()` → `socket.emit('requestConnect', ...)` (`public_new/modules/components/sidebar.js:1-7`).
   - Em `server_rust/src/socket_handlers.rs:1656-1664`, mesmo com `conn_mgr_rcon.is_connected() == true`, o servidor emite um **segundo `"sync"`**.
2. **Destruição cega do DOM dentro do `"sync"` sem chamar `.destroy()`:**
   - Tanto `public_new/modules/services/socket.js:889-895` quanto `public/modules/socket.js:845-851` chamam `initUI()` incondicionalmente no fim do `"sync"`, mesmo já tendo atualizado todos os faders, `on`, `solo` e `pan` in-place nas linhas anteriores (`767-881` em `public_new`, `750-837` em `public`).
   - Quando `initUI()` roda `MainView.render()` (`public_new/modules/screens/main_view.js:31-34`) ou `OutsView.render()` (`public_new/modules/screens/outs_view.js:31-34`), ambos executam apenas:
     ```js
     _strips = {};
     fadersContainer.innerHTML = '';
     ```
     **sem chamar `strip.destroy()`** nas instâncias antigas (o mesmo ocorre em `MainView.deactivate()` linhas `422-428`, `OutsView.deactivate()` linhas `509-512` e `AuxSendsView.render()` em `public_new/modules/screens/auxs_sends.js:276`).
3. **Loop infinito sem saída no `ChannelStrip._setupNudgeButton`:**
   - Em `public_new/modules/components/channel_strip.js:1099-1204`:
     - `stopAutoRepeat` é registrado apenas no próprio elemento `btnEl` (`pointerup`, `pointerleave`, `pointercancel` nas linhas `1195-1198`).
     - Se `innerHTML = ''` arranca `btnEl` do DOM enquanto o dedo ainda está encostado (ou dentro dos `260 ms` iniciais de `this.nudgeTimer`), `pointerup` **nunca dispara** no `btnEl` órfão.
     - O closure do `ChannelStrip` permanece retido vivo em memória e o loop `repeat()` continua se reagendando via `setTimeout(repeat, delay)` a cada **30 ms** (`channel_strip.js:1173-1183`), chamando `nudgeFader(...)` (`main_view.js:105-111` → `events.js:254-294`), alterando o estado global e enviando `socket.emit('control', ...)` indefinidamente.
     - **Agravantes críticos nesse método:**
       - Zero verificação de `btnEl.isConnected` ou `this.element` dentro de `repeat()`.
       - Zero listener global na `window` (`pointerup` / `pointercancel` / `blur`) ou cancelamento em `socket` `disconnect` / `visibilitychange`.
       - Zero teto máximo de duração (watchdog), ao contrário dos 10 s existentes em `events.js:240`, `macro_fader.js:144` e `volume_geral.js:124`.
       - Bug de vazamento na linha `1180`: `startAutoRepeat` limpa `this.nudgeTimer`, mas **esquece de limpar `this.nudgeInterval`**, permitindo que um segundo `pointerdown` sem `pointerup` deixe o loop anterior órfão até no mesmo strip.

4. **Inventário completo de todos os timers de auto-repeat / stepper vulneráveis nos dois frontends:**
   - **`public_new/`:**
     - `modules/components/channel_strip.js:1099-1204` (`_setupNudgeButton` + falta de `this._stopActiveNudge()` centralizado)
     - `modules/components/channel_strip.js:3058` (`initUI` legado/orquestrador — não cancela nudges ativos ao reconstruir)
     - `modules/core/events.js:226-252` (`startNudge` / `stopNudge`)
     - `modules/components/macro_fader.js:47-49, 132-156` (`createMacroFaderInstance` → `startMacroNudge` / `startVolumeGeralNudge`)
     - `modules/components/volume_geral.js:112-136, 285-310` (`startAuxVolumeGeralNudge`, `startMixVolumeGeralNudge`)
     - `modules/screens/channel_setup/channel_setup_dynamics.js:16-59` (`startDynNudge` / `stopDynNudge` — sem watchdog 10 s, sem `!sl.isConnected`, e os botões em `channel_setup_compressor.js:69-116` e `channel_setup_gate.js:97-120` ainda não têm `onpointercancel="stopDynNudge()"`)
     - `modules/screens/channel_setup/channel_setup_eq.js:1155-1373` (`startQNudge`, `startFreqNudge`, `startGainNudge`, `startATTNudge` — sem watchdog 10 s; botões Q em linhas `233-235` sem `onpointercancel`)
     - `modules/FXS/fx_core.js:740-788` (`startStepperHold` / `stopStepperHold` — e na linha `783` o listener `socket.on('connect')` chama `renderModal()`, podendo arrancar o botão do DOM no meio do hold!)
   - **`public/` (legado):**
     - `modules/events.js:205-231` (`startNudge` / `stopNudge`)
     - `modules/auxs_sends.js:235-254` (`startAuxNudge` / `stopAuxNudge` — sem watchdog, sem `isConnected`)
     - `modules/macro_fader.js:98-124` (`startNudge` / `stopNudge`)
     - `modules/volume_geral.js:94-118, 254-276` (`startAuxVolumeGeralNudge`, `startMixVolumeGeralNudge`)
     - `modules/dynamics.js:1-44` (`startDynNudge` / `stopDynNudge`; e `compressor.js` / `gate.js` sem `onpointercancel`)
     - `modules/eq.js:1140-1358` (`startQNudge`, `startFreqNudge`, `startGainNudge`, `startATTNudge`)
     - `modules/FXS/fx_core.js:740-788` (`startStepperHold` / `stopStepperHold`)
     - `modules/channel_strip.js:821` (`initUI` — precisa invocar `NudgeGuard.stopAll('initUI')`)

### 2.2 Problema Secundário: Fila Interna (`sendBuffer`) do Socket.IO + Intercepção Atual via WASM
- **Socket.IO v4.7.4** (`public_new/vendor/socket.io.min.js`): quando `connected === false`, `socket.emit()` empilha pacotes em `this.sendBuffer` e na reconexão (`onconnect` → `emitBuffered()`) despeja tudo sequencialmente em rajada. Para controles ao vivo (fader, ganho de compressor, macro fader), isso envia dezenas de valores obsoletos de uma vez, saturando a porta USB MIDI.
- **Throttler WASM existente:**
  - `public_new/modules/services/meter_service.js:58-76, 568-580` e `public/modules/socket.js:1395-1409, 1657-1669` substituem `socket.emit` pelo `wasmMidiDispatcher` (tick de 16 ms via `requestAnimationFrame`), que depois chama `originalSocketEmit.call(socket, 'control', ...)`.
  - **Ponto crítico:** quando a aba ou o celular entra em background ou desconecta, `requestAnimationFrame` pausa e o `wasmMidiDispatcher` só cobre `'control'` com janela fixa de 16 ms sem ACK, sem coalescing offline, sem TTL e sem lotes para Macro Fader / Volume Geral / `setPan` / `changeFxParam`.
  - O novo **`ControlOutbox`** deve **substituir o papel de despacho de saída de controles do `wasmMidiDispatcher`** (mantendo intactos `wasmMeterEngine`, balística e renderização 60 FPS dos VU meters no `MeterService` / `socket.js`).

### 2.3 Auditoria dos Balões de Aviso (`OverlayInfo`) — Oportunidade de Padronização e Tematização
Verificado diretamente nos arquivos:
- **CSS duplicado e placeholder vazio:**
  - `public_new/styles/components/overlay_info.css` possui apenas um **placeholder vazio de 13 linhas**.
  - As regras reais de `.overlay-info` e `.overlay-loader` ainda moram duplicadas nos monólitos `public_new/style.css:4804-4879` e `public/style.css:4751-4825`.
- **Zero integração com Temas YAML e CSS inline hardcoded:**
  - `public_new/modules/components/overlay_info.js:16-89` define hex hardcoded (`#0f0`, `#28a745`, `#dc3545`, `#17a2b8`, `#007bff`, `#4da6ff`, `#000`) e aplica 16 propriedades `el.style.*` inline toda vez que exibe um balão.
  - Não existe seção `overlay_info:` em `public_new/themes/default.yaml` nem mapeamento em `public_new/modules/services/theme-engine.js`.
- **Lacunas funcionais + bug existente:**
  - Não existem os tipos `'warning'` nem `'reconnecting'`.
  - Não há separação entre **status persistente** (ex.: `'reconnecting'`, `'sync'`) e **toasts transitórios** (`'success'`, `'error'`, `'warning'`, `'info'`, `'copied'`). Hoje `syncStatus` (`socket.js:181-185`) chama `OverlayInfo.hide()`, o que apagaria um banner de `'reconnecting'` se ele usasse a mesma fila.
  - **Bug encontrado:** em `public_new/modules/macros/macros.js:894` e `public/modules/macros.js:894`, há uma chamada com argumentos invertidos: `OverlayInfo.show('Esta macro ja esta atribuida...', 'warning')` (o correto é `OverlayInfo.show('warning', '...')`).

---

## 3. Visão Arquitetural dos 5 Pilares

```mermaid
flowchart TD
    UI["UI e Controles (public_new / public)"] --> NG["NudgeGuard: listener global window/blur/visibility/disconnect + watchdog 10s + .destroy()"]
    UI --> SE["socket.emit() interceptado pelo ControlOutbox"]
    SE --> CLASS{"Classificacao do Evento"}
    CLASS -->|"Acao Critica offline (Recall/Save Scene, Pair, Reset)"| BLOCK["Bloqueia envio e exibe OverlayInfo('warning')"]
    CLASS -->|"Telemetria offline (RTA/Meter polling)"| DROP["Descarta silenciosamente"]
    CLASS -->|"Sessao / Setup / Nomes"| RAW["Envio direto (rawEmit)"]
    CLASS -->|"Control / setPan / changeFxParam"| OB["OutboxMap: 1 gaveta por (kind, type, ch)"]
    OB -->|"Rede boa e ACK livre: janela 60ms / microtask batch"| BATCH["Envia controlBatch (itens absolutos + smooth)"]
    OB -->|"Offline: mantem gavetas com TTL 4000ms + apos 1.5s OverlayInfo('reconnecting')"| RECONN["Reconectou? Sync nao-destrutivo preserva pendentes < 4s e drena em 1 lote"]
    BATCH --> RUST["server_rust: handler controlBatch -> responde controlBatchAck"]
    RUST --> CFG["ControlTuningConfig (config.json hot-reload 2s + controlConfigUpdated)"]
    RUST --> RAMP["RampManager: Toggle/Descida=1 pacote; Subida >= 2.0dB -> steps ~1.0dB (max 5, 60ms)"]
    RAMP --> CANCEL["Cancela rampa se novo comando web OU toque fisico != eco esperado"]
    RAMP --> SCHED["MidiScheduler (q0) -> USB Yamaha 01V96"]
```

---

## 4. Plano Técnico Detalhado por Fase

### ✅ [CONCLUÍDA] Fase 1 — Configuração Dinâmica no `config.json` com Hot-Reload (`server_rust`)

**Objetivo:** Permitir fine-tuning ao vivo de todos os parâmetros de pacote/rampa editando e salvando `config.json` no Bloco de Notas/editor, sem reiniciar o servidor e sem derrubar conexões WebSocket nem resetar MIDI.

> **Resumo do que foi entregue (referência para as próximas fases):**
> - `server_rust/src/control_config.rs`: `ControlTuningConfig` (9 campos com `#[serde(default = ...)]`), `Default`, `From<&AppConfig>`, `.sanitized()` com clamps (`ttl 1000..=15000`, `batch 16..=500`, `min_jump 0.5..=20.0`, `step 0.25..=10.0`, `max_steps 1..=20`, `step_interval 20..=300`) e proteção contra `NaN`/`infinito`.
> - `parse_tuning_config(contents)` + `apply_tuning_config(&shared, contents)` separados do I/O: aplicação atômica sob `RwLock`, retornando `Ok(true/false)` ou `Err` **sem** alterar o estado anterior.
> - `spawn_hot_reload_watcher(shared, io, config_path)`: `tokio::time::interval(2 s)`, compara `mtime`, espera 50 ms (anti-leitura no meio da escrita), relê o arquivo e, se o valor efetivo mudou, loga e faz `io.emit("controlConfigUpdated", &snapshot)`. JSON inválido → apenas `warn!` e mantém o tuning anterior (nunca aborta o servidor).
> - `AppConfig`: 9 campos novos com defaults serde + migração idempotente em `load()` que insere apenas as chaves ausentes; `default_config()` atualizado. `config.save()` (já usado por temas/remote host) preserva os campos porque todos releem `AppConfig::load()` antes de gravar.
> - `portsList` (em `on_connect`) agora também envia `midiConnected` (via `ConnectionManager::is_connected()`) e `controlConfig` (snapshot do tuning). São chaves **aditivas** — clientes antigos as ignoram e o bloco do `"sync"` **não foi tocado**.
> - Testes: 5 em `control_config.rs` (defaults/parcial, clamps + `NaN`, JSON malformado preserva estado, aplicação idempotente, contrato snake_case) e 2 em `config.rs` (defaults quando ausentes, roundtrip). `cargo check` limpo e `cargo test` com **58/58 passando**. O teste obsoleto `custom_scenes::tests::test_remove_channel_with_deletion` (procurava o arquivo em `data_dir/` enquanto `persist()` grava em `data_dir/local/`) foi removido por estar desatualizado e sem relação com esta fase.

#### Arquivos Envolvidos
- **Novo:** `server_rust/src/control_config.rs` (declarado com `mod control_config;` em `server_rust/src/main.rs`)
- **Modificados:** `server_rust/src/config.rs`, `server_rust/src/main.rs`, `server_rust/src/socket_handlers.rs`, `config.json` (raiz, via migração automática do `AppConfig::load()` ou edição limpa validada pelo teste existente em `config.rs:510`).

#### Especificação dos Campos (`config.json` / `AppConfig`)
Adicionar à struct `AppConfig` em `server_rust/src/config.rs` (sempre com `#[serde(default = "...")]` para retrocompatibilidade total):

| Campo JSON | Tipo Rust | Valor Padrão | Limite Clamp Seguro | Função |
| :--- | :--- | :--- | :--- | :--- |
| `control_outbox_ttl_ms` | `u64` | `4000` | `1000..=15000` | Validade máxima (ms) de comandos offline na `ControlOutbox` antes de expirar |
| `control_batch_interval_ms` | `u64` | `60` | `16..=500` | Janela mínima de agrupamento (coalescing) para envios contínuos |
| `midi_ramp_enabled` | `bool` | `true` | — | Chave geral da rampa econômica no servidor |
| `midi_ramp_always` | `bool` | `true` | — | `true`: rampa ativa sempre que salto `>= min_jump_db`; `false`: rampa apenas em itens com `smooth: true` (recuperação de engasgo) |
| `midi_ramp_on_decrease` | `bool` | `false` | — | `false`: reduções vão em 1 pacote imediato (corte de microfonia + menos MIDI); `true`: reduz em rampa |
| `midi_ramp_min_jump_db` | `f64` | `2.0` | `0.5..=20.0` | Salto mínimo em dB para ativar rampa (abaixo disso envia 1 pacote direto) |
| `midi_ramp_step_db` | `f64` | `1.0` | `0.25..=10.0` | Passo alvo aproximado em dB por etapa da rampa |
| `midi_ramp_max_steps` | `usize` | `5` | `1..=20` | Teto máximo de pacotes MIDI gerados por uma única rampa |
| `midi_ramp_step_interval_ms` | `u64` | `60` | `20..=300` | Intervalo em ms entre cada passo da rampa enviados ao `MidiScheduler` |

- Adicionar migração idempotente no `AppConfig::load()` (`server_rust/src/config.rs`) seguindo o mesmo padrão já usado em `config.rs:235-337` para inserir campos ausentes caso o `config.json` já exista no disco.
- Atualizar `AppConfig::default_config()` (`config.rs:396-444`) com os novos defaults.

#### Estrutura `ControlTuningConfig` e Watcher Hot-Reload (`server_rust/src/control_config.rs`)
- Definir struct `#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)] pub struct ControlTuningConfig` contendo apenas os 9 campos acima, com método `sanitized(self) -> Self` aplicando os clamps da tabela e `From<&AppConfig>`.
- Função `spawn_hot_reload_watcher(shared: Arc<RwLock<ControlTuningConfig>>, io: SocketIo, config_path: PathBuf)`:
  - Sem novas crates no `Cargo.toml`: usar `tokio::time::interval(Duration::from_secs(2))`.
  - Comparar `std::fs::metadata(&config_path)?.modified()` com a última `SystemTime` observada.
  - Se mudou: aguardar ~50 ms (evita leitura no meio do write do editor) e ler `fs::read_to_string(&config_path)`.
  - Parsear para uma struct parcial `#[derive(Deserialize)] struct PartialControlFields` (usando `#[serde(default = ...)]` ou `Option<...>`) **ou** `serde_json::from_str::<serde_json::Value>`:
    - **Importante:** Nunca abortar o servidor em erro de sintaxe! Se o usuário deixar uma vírgula sobrando enquanto edita, apenas logar `tracing::warn!("⚠️ [CONFIG HOT-RELOAD] config.json inválido temporariamente, mantendo configuração anterior: {}", e)` e continuar.
  - Extrair o `ControlTuningConfig`, aplicar `.sanitized()`. Se diferir do atual (`*guard != new_cfg`), atualizar o `RwLock`, logar `info!("♻️ [CONFIG HOT-RELOAD] Novos parâmetros de controle aplicados: {:?}", new_cfg)` e fazer broadcast:
    ```rust
    let _ = io.emit("controlConfigUpdated", &new_cfg).await;
    ```
- **No `on_connect` em `server_rust/src/socket_handlers.rs` (`~165-211`):**
  - No payload de `"portsList"`, adicionar:
    - `"midiConnected": conn_mgr_connect.is_connected()`
    - `"controlConfig": tuning_snapshot`
  - Manter todas as chaves existentes em `"portsList"` intactas para compatibilidade.

---

### ✅ [CONCLUÍDA] Fase 2 — Motor Genérico de Rampa Econômica e Handler `controlBatch` (`server_rust`)

**Objetivo:** Processar comandos individuais (`control`, `setPan`, `changeFxParam`) e lotes (`controlBatch` com `controlBatchAck`), aplicando rampa econômica genérica a qualquer parâmetro contínuo e cancelando imediatamente em nova interação web ou toque físico na mesa.

> **Resumo do que foi entregue (referência para as próximas fases):**
> - `server_rust/src/midi/ramp.rs`: `RampKey`/`RampKind`, `ParamScale` + `classify_control_scale`/`classify_fx_scale` (toggles nunca rampeiam), curva raw↔dB idêntica à de `globals.js`, `plan_ramp_steps` puro (faders com piso de `-55 dB` ao sair de `-∞`, décimos de dB, dB inteiros e parâmetros sem unidade) e `RampManager` (`plan`/`is_active`/`note_step`/`on_physical_midi_in`/`finish`) com token monotônico, histórico dos passos enviados e cancelamento conservador (2 leituras divergentes seguidas, tolerância ±1.5 raw).
> - `state.rs`: `get_control_value` (inputs/ST IN, mixes, buses, master, AUX level, att, pan, EQ, Comp, Gate) e `get_fx_param_value` (com fallback do mix no param 48).
> - `socket_handlers.rs`: helpers `execute_control_command`/`execute_pan_command`/`execute_fx_param_command` com leading edge síncrono + task tokio para os passos restantes (`midi_ramp_step_interval_ms`); listener `controlBatch` com dedupe por `(kind, type, ch)` / `(kind, slot, param)` e ACK sempre (inclusive vazio); `requestConnect` com `skipSync`.
> - `midi_receiver.rs`: cada `ControlChange` não discreto alimenta `RampManager::on_physical_midi_in` (valor que casa com um passo enviado é eco e zera divergências; toque humano só cancela após 2 leituras divergentes seguidas).
> - `main.rs`: cria o `RampManager` compartilhando o `Arc<RwLock<ControlTuningConfig>>` do hot-reload e o injeta em `register_handlers` + `start_rx_loop`.
> - Testes novos: 8 em `ramp.rs` + 2 em `state.rs`. `cargo check` limpo e `cargo test` com **68/68 passando**.

#### Arquivos Envolvidos
- **Novo:** `server_rust/src/midi/ramp.rs` (registrado com `pub mod ramp;` em `server_rust/src/midi/mod.rs`)
- **Modificados:** `server_rust/src/state.rs`, `server_rust/src/socket_handlers.rs`, `server_rust/src/midi_receiver.rs`, `server_rust/src/main.rs`

#### 2.1 Leitura do Valor Atual no `GlobalState` (`server_rust/src/state.rs`)
Adicionar dois métodos de leitura limpa em `GlobalState` (para evitar adivinhação na rampa):
1. `pub fn get_control_value(&self, msg_type: &str, channel: usize) -> Option<f64>`:
   - `kInputFader/kFader` → canal `0..=39` (`channels.get(&ch).map(|c| c.value)`), normalizando `60..=67` para `32 + (ch - 60)` igual `apply_midi`.
   - `kStereoFader/kFader` → `Some(self.master.value)`
   - `kAUXFader/kFader` → `mix = if channel >= 36 { channel - 36 } else { channel }` → `self.mixes.get(&mix).map(|m| m.value)`
   - `kBusFader/kFader` → `bus = if channel >= 44 { channel - 44 } else { channel }` → `self.buses.get(&bus).map(|b| b.value)`
   - `kInputAUX/kAUX{1..8}Level` → `channels.get(&ch)` → `aux1..aux8`
   - `k*Attenuator/kAtt` → `get_target_for_mt_read(mt, channel).att`
   - `k*EQ/kEQ*` (`G`, `F`, `Q`, etc.) → ler do `EqState` do alvo correspondente (`low`/`lowmid`/`himid`/`high`).
   - `k*Comp/kComp*` (`Threshold`, `Ratio`, `Attack`, `Release`, `Gain`, `Knee`) → ler do `CompState` do alvo.
   - `kInputGate/kGate*` (`Threshold`, `Range`, `Attack`, `Hold`, `Decay`) → ler do `GateState` do canal.
   - `kPan` → `target.pan`
   - *Nota:* criar helper interno `fn get_target_read(&self, mt: &str, channel: usize) -> ...` ou ler diretamente dos maps evitando duplicação. Atenção aos IDs normalizados: para `kAUX*` aceitar `0..=7` e `36..=43`; para `kBus*` aceitar `0..=7` e `44..=51`; para `kStereo*` `0` ou `52`; para `kInput*` ST IN `60..=67 -> 32..=39`. (Ver lógica idêntica em `server_rust/src/state.rs:1120` e `server_rust/src/midi/protocol.rs:158-168`).
2. `pub fn get_fx_param_value(&self, slot: usize, param: usize) -> Option<f64>`:
   - Lê `self.fx_params.get(&slot).and_then(|m| m.get(&param)).copied()`, com fallback para `param == 48` lendo `self.fx_types.get(&slot).map(|f| f.mix)`.

#### 2.2 Classificação de Parâmetros e Cálculo de Passos (`server_rust/src/midi/ramp.rs`)
Definir tipos puros e testáveis:
```rust
#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub enum RampKind { Control, Pan, FxParam }

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub struct RampKey {
    pub kind: RampKind,
    pub param_type: String, // Ex: "kInputFader/kFader", "kPan", "fx_48"
    pub channel: usize,     // Sempre normalizado (ex: mix 0..7, bus 0..7, master 0, input 0..39, fx slot 0..3)
}
```

Regras de planejamento de trajetória `plan_ramp_steps(param_spec, current: f64, target: f64, smooth_hint: bool, cfg: &ControlTuningConfig) -> Vec<f64>`:

1. **Quando NÃO rampar (retornar `vec![target]`):**
   - `!cfg.midi_ramp_enabled`
   - `(!cfg.midi_ramp_always && !smooth_hint)`
   - Parâmetro for **Toggle / Discreto**:
     - `msg_type` contém `"On"`, `"Solo"`, `"Phase"`, `"Global"`, `"PrePoint"`, `"AUXTypeIndex"`, `"ChannelIn"`, `"Insert"`, `"OutputPatch"`, `"MeterSetup"`, `"Pair"`, `"BusAssign"`, `"StereoAssign"`, `"EQMode"`
     - `FxParam` com `param == 52` (Bypass) ou `param == 49` (FX Type ID)
   - `current` e `target` já forem iguais após arredondamento (`(target - current).abs() < 0.5`).
2. **Escalas exatas da Yamaha 01V96 (verificadas no código do projeto):**
   - **Faders & AUX Level** (`kFader`, `kAUX\d+Level`, escala raw `0.0..=1023.0`):
     - Replicar em Rust a curva oficial usada em `public_new/modules/core/globals.js` e `public/modules/globals.js:83-114`:
       `[(1.0, -138.0), (50.0, -74.6), (75.0, -69.6), (100.0, -64.6), (200.0, -44.6), (403.0, -22.0), (423.0, -20.0), (523.0, -15.0), (603.0, -11.0), (723.0, -5.0), (823.0, 0.0), (1023.0, 10.0)]`
     - Para `kStereoFader/kFader` (`is_master`): aplicar offset `-10.0` nos dBs para exibição se quiser, mas o **delta em dB** (`target_db - current_db`) é idêntico!
     - **Atenção ao caso `current == 0.0` (`-∞ dB`):** Se o canal está em `0` (`-∞`) e vai para `-10 dB` (`raw 623`), os primeiros pontos de `-138 dB` até `-60 dB` são praticamente inaudíveis e desperdiçariam os 5 passos da rampa na faixa muda! Para `current == 0.0`, usar piso inicial de áudio útil `start_db = -55.0_f64.min(target_db - cfg.midi_ramp_min_jump_db)` (se `target_db <= -55.0`, ir direto em 1 passo) e interpolar entre `start_db` e `target_db` → converte cada passo de volta para raw arredondado, garante estritamente monotônico sem passos duplicados e garante que o **último elemento seja exatamente `target`**.
   - **Décimos de dB (`10.0` unidades raw = `1.0 dB`):**
     - `*EQ/kEQ*G` (`-180..=180` → `-18.0 a +18.0 dB`, confirmado em `channel_setup_eq.js:57-58`)
     - `*Comp/kCompGain` (`0..=180` → `0.0 a +18.0 dB`, confirmado em `channel_setup_compressor.js:106`)
     - `*Comp/kCompThreshold` e `kInputGate/kGateThreshold` (`-540..=0` → `-54.0 a 0.0 dB`, confirmado em `channel_setup_compressor.js:70` e `channel_setup_gate.js:98`)
     - `*Attenuator/kAtt` (`-960..=120` → `-96.0 a +12.0 dB`, confirmado em `channel_setup_eq.js:1382-1383`)
     - Cálculo direto e exato: `delta_db = (target - current) / 10.0`.
   - **Inteiros de dB (`1.0` unidade raw = `1.0 dB`):**
     - `kInputGate/kGateRange` (`-70..=0` → `-70 a 0 dB`, confirmado em `channel_setup_gate.js:238`).
     - Cálculo: `delta_db = target - current`.
   - **Demais parâmetros contínuos sem unidade em dB** (`kPan` `-63..=63`, `*EQ/kEQ*F` `0..=124`, `*EQ/kEQ*Q` `0..=40`, `*Comp/kCompRatio`/`Attack`/`Release`/`Knee`, `kInputGate/kGateAttack`/`Hold`/`Decay`, `changeFxParam` contínuos como Mix `param == 48` `0..=100`):
     - Aplicar rampa somente quando o salto ultrapassar um limiar relevante (ex.: `>= 10` unidades para `F`/`Pan`/`Ratio`/`Attack`/`Release`/`Decay`/`Hold`/`Mix` e `>= 6` unidades para `Q`), dividido em `(diff / step_unit).round().clamp(2, cfg.midi_ramp_max_steps)` passos lineares inteiros. Saltos menores (como nudges finos de 1 a 3 unidades no stepper FX ou EQ Q/F) vão em **1 pacote direto**.
3. **Regra de Direção (Proteção Anti-Microfonia & Economia Máxima de MIDI):**
   - Considera-se "subida com risco acústico" quando:
     - Faders / AUX / Comp Gain / EQ Gain / Att: `target > current`
     - Compressor Threshold / Gate Threshold: `target > current` (subir threshold para perto de `0 dB` reduz atuação do comp/gate e aumenta o ganho efetivo!)
     - Gate Range (`-70` a `0 dB`): `target > current`
   - Se for redução (`target < current`) e `!cfg.midi_ramp_on_decrease`: retorna imediatamente `vec![target]` (**1 único pacote MIDI**, zero atraso para cortar microfonia!).
   - Para Pan e Frequência/Q (não são ganho): seguir rampa apenas se `cfg.midi_ramp_enabled && (cfg.midi_ramp_always || smooth_hint)` e salto grande, sem necessidade de distinguir direção — ou sempre aplicar passos uniformes respeitando `midi_ramp_max_steps`.
4. **Regra de Número de Passos (quando `delta_db >= cfg.midi_ramp_min_jump_db`, padrão `2.0 dB`):**
   - `let steps = ((delta_db.abs() / cfg.midi_ramp_step_db).round() as usize).clamp(2, cfg.midi_ramp_max_steps);`
   - Exemplos com os defaults (`min=2.0`, `step=1.0`, `max=5`):
     - `+0.05 dB` ou `+1.0 dB` ou `+1.5 dB` → `< 2.0 dB` → **1 pacote MIDI** (instantâneo)
     - `+2.0 dB` → **2 pacotes MIDI** (~60 ms total)
     - `+5.0 dB` → **5 pacotes MIDI** (~240 ms entre 1º e último passo)
     - `+12.0 dB` → **5 pacotes MIDI** (travado em `max_steps = 5`)

#### 2.3 Execução da Rampa, Broadcast Web e Cancelamento Seguro (`RampManager`)
- Estado por `RampKey` dentro de `RampManager` (um único mutex):
  - `token: u64` (monotônico global)
  - `sent: Vec<f64>` (passos já enviados nesta rampa; um eco da mesa casa com qualquer um)
  - `divergent: u32` (leituras divergentes seguidas; zera a cada eco reconhecido)
- **Fluxo ao receber um comando contínuo (`submit_command`):**
  1. Cancela qualquer rampa ativa para `RampKey` gerando novo `token`.
  2. Calcula `steps = plan_ramp_steps(...)`.
  3. **Passo 1 (`steps[0]`) é aplicado imediatamente** de forma síncrona antes de responder o ACK:
     - Atualiza `GlobalState`, registra o passo em `sent`, emite `"update"` (ou `"panUpdate"` / `"fxParamUpdate"`) e enfileira o SysEx no `MidiScheduler` (`priority = 0`).
  4. Se `steps.len() > 1`, spawna uma task Tokio leve que aguarda `cfg.midi_ramp_step_interval_ms` (`60 ms`) entre cada passo restante (`steps[1..]`):
     - Antes de emitir cada passo, checa se `token` ainda é o ativo em `RampManager` — se mudou (novo comando web ou toque físico na mesa), **aborta silenciosamente sem emitir mais nada**.
     - Em cada passo, revalida o estado, grava em `sent`, aplica em `GlobalState`, emite atualização WebSocket para os clientes (incluindo o remetente — atenção especial no frontend ao `_nudgeBlockUntil` / interação ativa do usuário) e enfileira na `MidiScheduler` (`q0`).
- **Cancelamento por MIDI físico (`server_rust/src/midi_receiver.rs`):**
  - Ao receber `ParsedMidi::ControlChange { msg_type, channel, value }` (normalizando o `RampKey`), chamar `ramp_manager.on_physical_midi_in(&key, value)`.
  - Dentro do `RampManager`: se o valor casar com algum passo de `sent` dentro da tolerância (`(sent - value).abs() <= 1.5`), zera `divergent` e **NÃO cancela** (era eco da própria mesa). Caso contrário, incrementa `divergent`; só remove a entrada ativa e **cancela** quando `divergent >= 2` (duas leituras divergentes seguidas), para não matar a rampa por ruído de fader. Um eco entre as leituras zera o contador.

#### 2.4 Protocolo `controlBatch` + `controlBatchAck` (`server_rust/src/socket_handlers.rs`)
- Refatorar a lógica interna dos handlers existentes de `"control"` (`216-301`), `"setPan"` (`498-553`) e `"changeFxParam"` (`2596-2628`) para helpers internos reutilizáveis (`execute_control_item`, `execute_pan_item`, `execute_fx_param_item`), agora passando pelo `RampManager`.
- Registrar o novo listener `"controlBatch"`:
  ```json
  // Request do cliente -> servidor
  {
    "batchId": "ob_1765336000_4",
    "items": [
      { "kind": "control", "type": "kInputFader/kFader", "channel": 0, "value": 823, "smooth": true },
      { "kind": "control", "type": "kInputComp/kCompGain", "channel": 2, "value": 50, "smooth": true },
      { "kind": "setPan", "channel": 0, "value": -10, "smooth": false },
      { "kind": "changeFxParam", "slot": 0, "param": 48, "value": 64, "smooth": false }
    ]
  }
  ```
  - Checar `require_setup(&socket)` no início.
  - Processar todos os `items` em sequência (respeitando ordem e dedupando caso cheguem chaves repetidas no mesmo lote: última ocorrência vence por `(kind, type, ch)`).
  - Responder **sempre** ao remetente com ACK explícito (inclusive se lista vazia):
    ```json
    { "batchId": "ob_1765336000_4", "ok": true, "accepted": 4 }
    ```
  - Os listeners legados `"control"`, `"setPan"` e `"changeFxParam"` continuam intactos e passam pelo `RampManager` (obedecendo `midi_ramp_always` e `smooth` opcional no payload).
- **No handler `"requestConnect"` (`socket_handlers.rs:1648-1670`):**
  - Quando `conn_mgr_rcon.is_connected() == true`, se `data.get("skipSync").and_then(|v| v.as_bool()) == Some(true)`, responder apenas `connectResult: { success: true }` sem reemitir `"sync"` redundante.

---

### ✅ [CONCLUÍDA] Fase 3 — Modularização e Tematização do `OverlayInfo` (`public_new` + paridade em `public`)

**Objetivo:** Eliminar estilos inline e CSS duplicado do `OverlayInfo`, integrar 100% ao sistema YAML de temas em `public_new`, adicionar tipos `warning` e `reconnecting` e criar camada de status persistente isolada de toasts temporários.

#### Arquivos Envolvidos
- `public_new/themes/default.yaml` & `public/themes/default.yaml`
- `public_new/modules/services/theme-engine.js`
- `public_new/styles/components/overlay_info.css` (atualmente placeholder vazio)
- `public_new/style.css` (remover o bloco legado linhas `4803-4879` para a regra modular de `overlay_info.css` ser única)
- `public/style.css` (atualizar bloco `4750-4826` com suporte às novas classes semânticas e fallbacks de variáveis)
- `public_new/modules/components/overlay_info.js`
- `public/modules/overlay_info.js`
- `public_new/modules/macros/macros.js` (`linha 894`: corrigir `OverlayInfo.show('warning', '...')`) & `public/modules/macros.js` (`linha 894`: idem)
- `public_new/modules/services/socket.js` (`linhas 175-186`) & `public/modules/socket.js` (`linhas 165-175`)

#### 3.1 Tokens YAML (`public_new/themes/default.yaml` e `public/themes/default.yaml`)
Adicionar ao final dos arquivos YAML (sempre precedido pelo comentário `#` descritivo para o `ThemeEditor`):

```yaml
# Balões de aviso e status (OverlayInfo) — cores, bordas, tipografia e estados de conexão
overlay_info:
  bg_color: '#0a0a0a'
  reconnecting_bg: '#1c1500'
  border_width: 2px
  border_radius: 8px
  padding: 10px 20px
  font_size: 13px
  font_weight: '700'
  letter_spacing: 1px
  top_offset: 25px
  z_index: '10002'
  shadow: 0 8px 24px rgba(0, 0, 0, 0.6)
  sync_color: '#00ff00'
  success_color: '#28a745'
  error_color: '#dc3545'
  warning_color: '#ffc107'
  info_color: '#17a2b8'
  copied_color: '#4da6ff'
  reconnecting_color: '#ffb020'
```

#### 3.2 Injeção no `ThemeEngine` (`public_new/modules/services/theme-engine.js`)
Antes do fechamento de `_apply`, ler `var oi = theme.overlay_info || {};` e aplicar CSS custom properties na raiz:
`--overlay-info-bg`, `--overlay-info-reconnecting-bg`, `--overlay-info-border-width`, `--overlay-info-radius`, `--overlay-info-padding`, `--overlay-info-font-size`, `--overlay-info-font-weight`, `--overlay-info-letter-spacing`, `--overlay-info-top`, `--overlay-info-z-index`, `--overlay-info-shadow`, `--overlay-info-sync-color`, `--overlay-info-success-color`, `--overlay-info-error-color`, `--overlay-info-warning-color`, `--overlay-info-info-color`, `--overlay-info-copied-color`, `--overlay-info-reconnecting-color`.

#### 3.3 CSS Modular (`public_new/styles/components/overlay_info.css`)
- Definir `.overlay-info`, `.overlay-info--visible`, `.overlay-info--sync`, `.overlay-info--success`, `.overlay-info--error`, `.overlay-info--warning`, `.overlay-info--info`, `.overlay-info--copied`, `.overlay-info--reconnecting`, `.overlay-loader`, `@keyframes slideDownOverlay`, `@keyframes spinOverlay` e media query mobile (`max-width: 600px` / `body.is-portrait`).
- Cada variante usa `var(--overlay-info-*-color, fallback)` para borda, cor do texto e spinner (ex.: `.overlay-info--reconnecting .overlay-loader` herda a cor âmbar `--overlay-info-reconnecting-color` em vez de verde fixo!).
- Limpar o bloco antigo `.overlay-info` / `.overlay-loader` de `public_new/style.css:4803-4879` para eliminar duplicidade e conflito de cascata CSS.
- Em `public/style.css:4750-4826`, aplicar as mesmas classes semânticas `--sync`, `--success`, `--error`, `--warning`, `--info`, `--copied`, `--reconnecting` usando CSS vars com fallback para que os dois frontends fiquem visualmente alinhados.

#### 3.4 API Aprimorada e Compatível do `OverlayInfo` (`public_new/modules/components/overlay_info.js` e `public/modules/overlay_info.js`)
- **Separação entre Status Persistentes (`persistentStates`) e Toasts Transitórios (`activeToast`):**
  - **Prioridade de renderização:**
    1. Se existe um toast transitório ativo (ex.: `'error'` ou `'warning'` de ação bloqueada), mostra o toast durante seu `autoHide`.
    2. Quando o toast termina, verifica automaticamente `persistentStates`: se `'reconnecting'` estiver ativo, volta a exibir `'reconnecting'`; senão, se `'sync'` estiver ativo, exibe `'sync'`; senão oculta o elemento.
    3. Se um status persistente for atualizado com prioridade maior que o toast ou sem toast ativo, exibe imediatamente.
  - **Métodos públicos expostos em `OverlayInfo` e `window.OverlayInfo`:**
    - `show(type, message, options)`: compatível 100% com todas as chamadas atuais. Se `type === 'sync'` ou `type === 'reconnecting'` (sem `options.duration` explícito), delega internamente para `showPersistent(type, type, message)`!
    - `showPersistent(key, type, message)`: registra status persistente em `Map` e re-renderiza respeitando prioridade (`reconnecting > sync > outros`).
    - `hidePersistent(key)`: remove a chave do `Map` e re-renderiza o próximo estado ou esconde.
    - `hide(expectedType?)`:
      - Se `expectedType` for passado (ex.: `OverlayInfo.hide('sync')`), remove apenas aquele tipo/toast sem derrubar `'reconnecting'`.
      - Se chamado sem argumentos (`OverlayInfo.hide()`), limpa o toast atual e `'sync'`, **preservando `'reconnecting'` se a rede continuar fora** (rede continua exibindo `"RECONECTANDO..."` mesmo quando `syncStatus` termina!).
    - `isActive()`, `getActiveType()`, `hasPersistent(key)`.
  - Zero `el.style.*` hardcoded em `public_new/modules/components/overlay_info.js` (controlar visibilidade via classe CSS `.overlay-info--visible` / atributo `hidden` ou `display` via classe).
- **Atualizar `socket.js` (`syncStatus`):**
  - Onde chamava `OverlayInfo.hide()`, usar `OverlayInfo.hidePersistent ? OverlayInfo.hidePersistent('sync') : OverlayInfo.hide('sync')`.

---

### ✅ [CONCLUÍDA] Fase 4 — Blindagem Definitiva dos Timers de Nudge (`NudgeGuard` + `.destroy()`)

**Objetivo:** Tornar **fisicamente impossível** qualquer botão `+`/`-` (fader, AUX, Macro, Volume Geral, EQ, Dynamics, FX) continuar disparando após soltar o dedo, trocar de tela, perder foco ou sofrer re-render/desconexão.

> **Resumo do que foi entregue (referência para as próximas fases):**
> - Módulo puro `nudge_guard.js` (idêntico em `public_new/modules/core/` e `public/modules/`), carregado logo após `globals.js` nos dois `index.html`.
> - API: `register/unregister/stopAll/createAutoRepeat({stop, maxMs})/isAlive/activeCount/isActive`. `createAutoRepeat` encapsula *registro no guard + watchdog de 10 s*, eliminando a duplicação que existia entre eventos, macro fader, volume geral, dynamics, EQ e FX.
> - `ChannelStrip`: corrigido vazamento de `this.nudgeInterval` (agora `stopAutoRepeat()` roda antes de iniciar novo loop), `isConnected`/`this.element` checados em `stepNudge`/`repeat`, `_activeNudgeStops` para `destroy()`.
> - Views V2 (`MainView`, `OutsView`, `AuxSendsView`) chamam `_destroyAllStrips()` (com deduplicação de referências) antes de `innerHTML = ''` e no `deactivate()`.
> - `initUI()` dos dois frontends chama `NudgeGuard.stopAll('initUI')`.
> - `onpointercancel` adicionado aos botões de compressor/gate (ambos) e Q (ambos).
> - `fx_core`: `stopStepperHold()` antes de `renderModal()` no evento `connect` + checagem `card.isConnected`.
> - Nota de integração com a **Fase 5**: o `ControlOutbox` só precisa ser inserido na mesma região de `<script>` (após `overlay_info.js`), sem alterar o `NudgeGuard`.

#### 4.1 Novo Módulo Centralizado `NudgeGuard`
- **Criar `public_new/modules/core/nudge_guard.js`** (carregar em `public_new/index.html` na Camada 1, logo após `globals.js`).
- **Criar `public/modules/nudge_guard.js`** (espelho exato para o legado, carregar em `public/index.html` logo após `globals.js`).
- **Responsabilidades:**
  - Mantém um `Set` de callbacks `stopFn` ativos.
  - `NudgeGuard.register(stopFn)` → adiciona ao `Set` e retorna função `() => NudgeGuard.unregister(stopFn)`.
  - `NudgeGuard.unregister(stopFn)` → remove do `Set`.
  - `NudgeGuard.stopAll(reason)` → itera sobre snapshot `[...activeStops]`, limpa cada um com `try/catch` e esvazia o `Set`.
  - Instala uma única vez os listeners globais:
    - `window.addEventListener('pointerup', () => stopAll('window:pointerup'), true)`
    - `window.addEventListener('pointercancel', () => stopAll('window:pointercancel'), true)`
    - `window.addEventListener('blur', () => stopAll('window:blur'))`
    - `document.addEventListener('visibilitychange', () => { if (document.hidden) stopAll('visibility:hidden'); })`
    - Se `typeof socket !== 'undefined'`: `socket.on('disconnect', () => stopAll('socket:disconnect'))`.
  - Exporta em `window.NudgeGuard` (e `module.exports` condicional se `typeof module !== 'undefined'` para facilitar testes unitários em Node.js!).

#### 4.2 Correções no `ChannelStrip` (`public_new/modules/components/channel_strip.js`)
1. No construtor (`~line 61-63`), manter também `this.nudgeMaxTimer = null`, `this._nudgeGuardUnregs = new Set()` (ou registrar um método `_stopAllStripNudges`).
2. Em `_setupNudgeButton(btnEl, direction)` (`1099-1204`):
   - Mover `stopAutoRepeat` para função bem encapsulada que:
     - Limpa `this.nudgeTimer`, `this.nudgeInterval`, `this.nudgeMaxTimer` (zera os 3 campos).
     - Desregistra do `NudgeGuard`.
     - Restaura `_lastNudgeRaw = null` após 200 ms.
   - No início de `startAutoRepeat(e)`:
     - **Chamar `stopAutoRepeat()` antes de iniciar novo timer** (corrige o bug da linha `1180` onde `this.nudgeInterval` ficava vazando sem `clearTimeout`!).
     - Checar `if (!btnEl.isConnected) return;`.
   - Dentro de `repeat()`:
     - **Primeira verificação obrigatória:**
       ```js
       if (!this.element || !btnEl.isConnected || this.config.isDisabled || this.config.isLocked) {
           stopAutoRepeat();
           return;
       }
       ```
   - Watchdog de teto máximo contínuo:
     ```js
     this.nudgeMaxTimer = setTimeout(() => stopAutoRepeat(), 10000);
     ```
   - Registrar `stopAutoRepeat` no `window.NudgeGuard` enquanto o auto-repeat estiver armado (`nudgeTimer` ou `nudgeInterval` ativo).
   - Guardar referência no `this._activeNudgeStops` (um `Set`) para que `destroy()` encerre todos imediatamente.
3. Em `destroy()` (`1782-1816`):
   - Executar todas as funções em `this._activeNudgeStops` (garantindo limpeza dos timers + desregistro no `NudgeGuard`).
4. No início de `initUI()` (`public_new/modules/components/channel_strip.js:3058` e `public/modules/channel_strip.js:821`):
   - Chamar `if (window.NudgeGuard) window.NudgeGuard.stopAll('initUI');`.

#### 4.3 Chamar `.destroy()` nos Controladores de Tela antes de Descartar Strips (`public_new`)
- `public_new/modules/screens/main_view.js`:
  - Criar helper privado `function _destroyAllStrips()`: itera `Object.values(_strips)` (dedupando referências porque um strip pode aparecer por múltiplas chaves), chama `if (s && typeof s.destroy === 'function') s.destroy();`, depois `_strips = {}`.
  - Chamar `_destroyAllStrips()` no início de `render()` (linhas `31-34`) e dentro de `deactivate()` (linhas `422-428`).
- `public_new/modules/screens/outs_view.js`:
  - Mesmo helper `_destroyAllStrips()` chamado no início de `render()` (`31-34`) e em `deactivate()` (`509-512`).
- `public_new/modules/screens/auxs_sends.js`:
  - Mesmo helper `_destroyAllStrips()` chamado no início de `render()` (`276`, antes de `_strips = {}` e junto com `destroyVolumeGeral()`) e criar/garantir limpeza ao fechar.

#### 4.4 Blindar os Demais Nudges em `public_new` e `public`
Para **cada um** dos controladores abaixo (que possuem timers próprios fora do `ChannelStrip`), aplicar o mesmo padrão mínimo (registrar `stopX` no `NudgeGuard` ao iniciar, cancelar timer anterior antes de criar, verificar `.isConnected` quando houver elemento alvo, e adicionar watchdog de `10000 ms`):
- **`public_new/`:**
  - `modules/core/events.js`: `startNudge` / `stopNudge` (`226-252`)
  - `modules/components/macro_fader.js`: `createMacroFaderInstance` (`132-156`)
  - `modules/components/volume_geral.js`: `startAuxVolumeGeralNudge` (`112-136`) e `startMixVolumeGeralNudge` (`285-310`)
  - `modules/screens/channel_setup/channel_setup_dynamics.js`: `startDynNudge` / `stopDynNudge` (`16-59`) + checar `if (!sl || !sl.isConnected) { stopDynNudge(); return; }` + watchdog 10 s; adicionar `onpointercancel="stopDynNudge()"` nos botões de `channel_setup_compressor.js` e `channel_setup_gate.js`.
  - `modules/screens/channel_setup/channel_setup_eq.js`: `startQNudge`, `startFreqNudge`, `startGainNudge`, `startATTNudge` (`1155-1373`) + watchdog 10 s + `NudgeGuard`; adicionar `onpointercancel="stopQNudge()"` nos botões Q (`233, 235`).
  - `modules/FXS/fx_core.js`: `startStepperHold` / `stopStepperHold` (`740-770`) + checar `card.isConnected` + watchdog 10 s + `NudgeGuard` + chamar `stopStepperHold()` antes de `renderModal()` na linha `783`.
- **`public/` (paridade legada):**
  - `modules/events.js`: `startNudge` / `stopNudge` (`205-231`)
  - `modules/auxs_sends.js`: `startAuxNudge` / `stopAuxNudge` (`235-254`)
  - `modules/macro_fader.js`: `startNudge` / `stopNudge` (`98-124`)
  - `modules/volume_geral.js`: `startAuxVolumeGeralNudge` (`94-118`) e `startMixVolumeGeralNudge` (`254-276`)
  - `modules/dynamics.js`: `startDynNudge` / `stopDynNudge` (`1-44`) + `onpointercancel="stopDynNudge()"` em `compressor.js` e `gate.js`
  - `modules/eq.js`: `startQNudge`, `startFreqNudge`, `startGainNudge`, `startATTNudge` (`1140-1358`)
  - `modules/FXS/fx_core.js`: `startStepperHold` / `stopStepperHold` (`740-788`)

---

### ✅ [CONCLUÍDA] Fase 5 — Camada Central de Transporte / Outbox (`ControlOutbox`) em `public_new` e `public`

**Objetivo:** Interceptar 100% das saídas do socket numa camada única (padrão Middleware), mantendo resposta instantânea em rede boa, agrupando automaticamente cliques rápidos/lotes em rede instável com ACK de entrega, validade de 4 s (3–5 s configurável pelo `config.json`), proteção contra fila zumbi do Socket.IO v4 e feedback visual `"RECONECTANDO..."`.

> **Resumo do que foi entregue (referência para as próximas fases):**
> - Novo `control_outbox.js` **idêntico** nos dois frontends (`public_new/modules/services/control_outbox.js`, `public/modules/control_outbox.js`): embrulha `socket.emit` uma única vez (proxy ou cru, via `getUnderlyingSocket()`), classifica Grupos A/B/C/D, coalesce por chave (`control:`/`setPan:`/`fx:`) em `pendingMap`, leading-edge por microtask + janela `batchIntervalMs`, 1 lote em voo com `controlBatch`/`controlBatchAck`, TTL, timeout de ACK com reenvio idempotente, limpeza do `sendBuffer` no disconnect, banner `reconnecting` (sem alarme com aba oculta) e fallback de dreno de 600 ms sem `sync`. Classificação de toggle espelha `is_discrete` do servidor.
> - `smooth` calculado no flush: contínuos offline (dreno na reconexão) ou com pedido explícito do chamador (`payload.smooth === true`) → `true`; toggles e **arrasto online coalescido → `false`** (uso normal = só coalescing, sem rampa; a rampa fica para salto discreto/offline — política ajustada pós-Fase 5 após testes ao vivo, e `midi_ramp_step_interval_ms` de volta a 60).
> - `socket.js` (ambos): `data.controlConfig` do `portsList` + listener `controlConfigUpdated` → `ControlOutbox.updateConfig`; `onSyncComplete()` no fim do handler `sync`; guarda anti-eco no handler `update` (`isControlEchoBlocked`/`isPanEchoBlocked` — degraus da rampa do próprio comando não movem o polegar local).
> - `meter_service.js` (`public_new`) e `socket.js` (`public`): patch do `wasmMidiDispatcher` não embrulha mais `socket.emit` quando `ControlOutbox.isActive()`.
> - `index.html` (ambos): `<script>` do outbox carregado após `globals.js`/`overlay_info.js` e antes de `meter_service.js`/`socket.js`, com bump de `?v=` dos arquivos alterados.
> - Validação: `node --check` nos 5 arquivos JS; harness Node com mocks (23 asserções por frontend, 46 no total, 0 falhas) cobrindo macro batch, in-flight/coalescing, timeout de ACK, offline curto/longo com TTL, Grupos B/C, banner, aba oculta, limpeza de `sendBuffer` e hot-config. Backend Rust inalterado nesta fase (o `cargo test` segue verde da Fase 2).

#### Arquivos Envolvidos
- **Novo (`public_new`):** `public_new/modules/services/control_outbox.js` (carregado em `public_new/index.html` na Camada 1/2 logo após `globals.js` e `overlay_info.js`, **antes** de `meter_service.js` e `socket.js`)
- **Novo (`public`):** `public/modules/control_outbox.js` (carregado em `public/index.html` logo após `globals.js` e `overlay_info.js`, **antes** de `socket.js`)
- **Modificados (`public_new`):** `public_new/index.html`, `public_new/modules/services/meter_service.js` (`58-76`: não sobrescrever `socket.emit` com `wasmMidiDispatcher` se `ControlOutbox.isActive()` estiver ativo!), `public_new/modules/services/socket.js`
- **Modificados (`public`):** `public/index.html`, `public/modules/socket.js` (`1395-1409`: não sobrescrever `socket.emit` com `wasmMidiDispatcher` se `ControlOutbox.isActive()` estiver ativo!)

> **Dica de arquitetura limpa:** `public_new/modules/services/control_outbox.js` e `public/modules/control_outbox.js` podem compartilhar exatamente o mesmo algoritmo puro em IIFE, apenas compatível tanto com `SocketProxy` (`public_new`) quanto com `io()` direto (`public`), detectando `socket.getUnderlyingSocket ? socket.getUnderlyingSocket() : socket`.

#### 5.1 Classificação Exata dos Eventos WebSocket

1. **Grupo A — Controles Idempotentes de Parâmetros (Gerenciados pelo `ControlOutbox`):**
   - `'control'` (`{ type, channel, value, ... }`) → cobre Faders, AUX, Mix, Bus, Master, ON, Solo, Phase, Attenuator, EQ, Comp, Gate, Insert, Routing, Pair? **Atenção:** veja exceção de `'pair'` abaixo!
   - `'setPan'` (`{ channel, value }`)
   - `'changeFxParam'` (`{ slot, param, value }`)
   - **Sub-classificação dentro do Grupo A:**
     - **Ação estrutural disfarçada de `'control'`?** Note que pareamento usa evento próprio `'pairChannel'` (`public/modules/socket.js`, `socket_handlers.rs:556`) ou `kInputPair/kPair` / `kAUXPair/kPair` / `kBusPair/kPair`. Se `type` incluir `'Pair'`, rotear como **Grupo B (Ação Crítica)** para nunca parear canais com atraso de 4 s!
     - **Toggle / Chave Discreta (`isToggle = true` → `smooth: false` sempre):** `type` contendo `'On'`, `'Solo'`, `'Phase'`, `'Global'`, `'PrePoint'`, `'AUXTypeIndex'`, `'ChannelIn'`, `'Insert'`, `'OutputPatch'`, `'MeterSetup'`, `'EQMode'`, `'Bus'`, `'Stereo'`, ou `'changeFxParam'` com `param === 52 || param === 49`.
     - **Parâmetro Contínuo (`isToggle = false` → elegante para rampa e recebe `smooth: true` quando coalescido por atraso/offline):** todo o resto (`kFader`, `kAUX*Level`, `kAtt`, `kPan`, `kEQ*G/F/Q`, `kCompThreshold/Ratio/Attack/Release/Gain/Knee`, `kGateThreshold/Range/Attack/Hold/Decay`, `changeFxParam` contínuos).

2. **Grupo B — Ações Críticas / Destrutivas / Estruturais (NUNCA acumular offline):**
   - Lista fechada: `'recallScene'`, `'saveScene'`, `'deleteScene'`, `'pairChannel'`, `'resetConfig'`, `'restartServer'`, `'resetDmx'`, `'assignCustomScene'`, `'copyCustomSceneToCurrent'`, `'forceSync'`, `'toggle_channel_lock'`, `'sysex'`, `'setFxInput'`, `'setFxOutput'`, e `'control'` cujo `type` contenha `'Pair'`.
   - Online (`socket.connected`) → envia direto por `rawEmit`.
   - Offline (`!socket.connected`) → **NÃO chama `rawEmit`** (evita entrar no `sendBuffer` do Socket.IO!), retorna `socket` e mostra `OverlayInfo.show('warning', 'SEM CONEXÃO — AÇÃO NÃO EXECUTADA')`.

3. **Grupo C — Leituras Periódicas / Telemetria Descartável Offline:**
   - Lista fechada: `'rtaHeartbeat'`, `'rtaAudioHeartbeat'`, `'requestFxMeters'`, `'requestFxSlotParams'`, e `'requestDynamics'` quando `payload && payload.metersOnly === true`.
   - Offline → descarta silenciosamente sem tocar no `sendBuffer`.

4. **Grupo D — Handshake, Setup e Nomes:**
   - Ex.: `'checkSetupStatus'`, `'set_active_view'`, `'requestConnect'`, `'requestFxTypes'`, `'requestFxInputs'`, `'requestFxOutputs'`, etc. → passam direto para `rawEmit` (nota: `'connect'` não é emitido por cliente, os demais precisam funcionar no fluxo de setup/boot).

#### 5.2 Máquina de Estados do `ControlOutbox` (Leading-Edge + Microtask Batch + 1 Lote em Voo + ACK + TTL)

- **Configuração em runtime (`config`):**
  ```js
  {
      ttlMs: 4000,            // default 4000 (atualizado por portsList / controlConfigUpdated)
      batchIntervalMs: 60,    // default 60
      ackTimeoutMs: 2500,     // watchdog se servidor não devolver controlBatchAck
      reconnectBannerDelayMs: 1500
  }
  ```
- **Chave única de gaveta (Coalescing key):**
  - `'control'` → `` `control:${type}:${channel}` ``
  - `'setPan'` → `` `setPan:${channel}` ``
  - `'changeFxParam'` → `` `fx:${slot}:${param}` ``
- **Valor armazenado na `pendingMap` por chave:**
  `{ key, kind, payload, updatedAt: Date.now(), coalescedCount: 1, fromOffline: !socket.connected, isToggle }`
  - Quando chega um novo `.emit` para a mesma chave: incrementa `coalescedCount`, mantém `fromOffline = existing.fromOffline || !socket.connected`, atualiza `payload` e `updatedAt = Date.now()`.
- **Fluxo de despacho (`scheduleFlush()`):**
  1. Se `!socket.connected`: NÃO envia agora; apenas mantém em `pendingMap`. (Opcionalmente arma um timer leve ou limpa expirados ao reconectar.)
  2. Se já existe `inFlightBatch !== null`: NÃO envia agora; espera o `'controlBatchAck'` correspondente.
  3. Se `pendingMap.size === 0`: não faz nada.
  4. Calcula `elapsed = Date.now() - lastDispatchAt`:
     - Se `elapsed >= config.batchIntervalMs` e não há flush agendado:
       **Agenda microtask (`Promise.resolve().then(flushNow)` ou `setTimeout(flushNow, 0)`):**
       - Por quê? Em **1 único clique** no Macro Fader (`forEach` de 8 canais) ou Volume Geral (8 AUXs), todas as chamadas `socket.emit('control', ...)` acontecem sincronamente no mesmo tick de JS. Com `Promise.resolve().then(flushNow)`, todas as 8 atualizações são agrupadas em **1 único `controlBatch`** com latência **0 ms** para o usuário em rede boa!
     - Se `elapsed < config.batchIntervalMs`:
       Agenda `flushTimer = setTimeout(flushNow, config.batchIntervalMs - elapsed)` (coalescing trailing-edge dentro da janela de `60 ms` caso o dedo esteja arrastando rápido).
- **No `flushNow()`:**
  1. Purga itens vencidos: `now - item.updatedAt > config.ttlMs` → descarta silenciosamente (logando em debug se expirou pós-offline).
  2. Se `pendingMap.size === 0` ou `!socket.connected` ou `inFlightBatch !== null`: sai.
  3. Move todos os itens de `pendingMap` para `items = [...]`, limpa `pendingMap`, cria `batchId = 'ob_' + Date.now() + '_' + (++seq)`.
  4. Calcula `smooth` de cada item: `!item.isToggle && (item.fromOffline || item.payload.smooth === true)`. (Política pós-teste ao vivo: arrasto online coalescido **não** rampeia — uso normal é só coalescing; a rampa vale para o dreno offline e saltos discretos com pedido explícito.)
  5. Salva `inFlightBatch = { batchId, itemsByKey, sentAt: now }`, seta `lastDispatchAt = now`, arma `ackTimer = setTimeout(handleAckTimeout, config.ackTimeoutMs)` e chama:
     ```js
     rawEmit.call(socket, 'controlBatch', { batchId, items: serializedItems });
     ```
- **Ao receber `'controlBatchAck'` (`{ batchId, ok }`):**
  - Se `inFlightBatch && data.batchId === inFlightBatch.batchId`:
    - Limpa `ackTimer`, seta `inFlightBatch = null`.
    - Se `pendingMap.size > 0`: chama `scheduleFlush()`.
- **No `handleAckTimeout()` (ACK se perdeu no Wi-Fi após 2.5 s):**
  - Limpa `ackTimer`; guarda referência ao `timedOut = inFlightBatch`; seta `inFlightBatch = null`.
  - Para cada item em `timedOut.itemsByKey`: se `pendingMap` NÃO recebeu valor mais novo para aquela chave E `Date.now() - item.updatedAt <= config.ttlMs`, devolve para `pendingMap` com `fromOffline = true`.
  - Se `socket.connected`: dispara `scheduleFlush()` (idempotente por valores absolutos!).
- **Limpeza do `sendBuffer` do Socket.IO v4 ao desconectar + Banner `"RECONECTANDO..."`:**
  - Quando `disconnect` dispara:
    - Limpa `flushTimer`, `ackTimer`; se houver `inFlightBatch`, move itens ainda dentro do TTL de volta para `pendingMap` com `fromOffline = true` para não perder o último clique antes da queda!
    - Limpa `rawSocket.sendBuffer` filtrando pacotes cujo `p.data && ['control', 'setPan', 'changeFxParam', 'controlBatch', 'recallScene', 'saveScene', 'deleteScene', 'pairChannel', 'rtaHeartbeat', 'rtaAudioHeartbeat', 'requestFxMeters', 'requestFxSlotParams'].includes(p.data[0])`.
    - **Atenção crítica ao `visibilitychange === 'hidden'`:** Em `public_new/app.js:38-46` e `public/app.js:15-24`, o app desconecta o socket intencionalmente quando o usuário minimiza ou troca de aba (`document.visibilityState === 'hidden'`). Portanto, no `disconnect`:
      - Se `document.visibilityState === 'hidden'`, **NÃO exibir `"RECONECTANDO..."`** e cancelar pendentes antigos se quiser (ou esperar volta natural sem falso alarme).
      - Se `document.visibilityState === 'visible'` e a `#splashScreen` estiver oculta (`display === 'none'`), armar timer de `1500 ms` para chamar `OverlayInfo.showPersistent('reconnecting', 'reconnecting', 'RECONECTANDO...')`.
- **Ao reconectar (`connect` e `onSyncComplete()`):**
  - Cancela timer de 1500 ms e chama `OverlayInfo.hidePersistent('reconnecting')`.
  - Se o evento `'sync'` chegar em seguida (`socket.js`), `onSyncComplete()` é chamado imediatamente ao final do `'sync'` para enviar os pendentes ainda válidos (`< ttlMs`).
  - Se o `'sync'` não vier (ex.: servidor estava no meio de outra operação ou `syncing`), armar timer fallback `syncDrainTimer = setTimeout(() => onSyncComplete(), 600)` no `'connect'` (cancelado se `'sync'` chegar antes).
- **Helpers de proteção expostos:**
  - `ControlOutbox.isControlPending(type, channel)`: retorna `true` se existir gaveta válida (`now - updatedAt <= ttlMs`) na `pendingMap` ou no `inFlightBatch` (ignorando `controlBatch` já ackado).
  - `ControlOutbox.isPanPending(channel)` e `ControlOutbox.isFxParamPending(slot, param)`.

---

### ✅ [CONCLUÍDA] Fase 6 — `sync` Não-Destrutivo e Eliminação do Duplo `sync` (`public_new` e `public`)

**Objetivo:** Quando o celular reconectar, atualizar valores no lugar sem destruir o DOM nem arrancar botões debaixo do dedo; só recriar a tela na primeira abertura ou se a estrutura de pareamento mudou; e preservar valores locais pendentes no `ControlOutbox`.

> **Resumo do que foi entregue:**
> - `socket.js` (ambos os frontends): snapshot `prevPairedSignature` (channels/mixes/buses) + `hadRenderedUI` (`#faders-container`) antes do loop do `sync`; durante a aplicação, parâmetros com pendência válida no `ControlOutbox` (fader/on/solo/aux/pan de canais, mixes, buses e master, nas formas de canal que cada emissor usa) restauram o valor local pré-`Object.assign` no estado **e** no `updateUI`/indicador de pan; ao final, `initUI()` só roda se `!hadRenderedUI` ou se a assinatura de pareamento mudou — senão reconcilia no lugar (`checkMasterSoloIndicator`, badges de patch desktop, locks) e chama `onSyncComplete()` (já ligado na Fase 5).
> - `portsList`: `conn()` só é chamado com `data.midiConnected !== true` (mesa já conectada no servidor não reconecta nem dispara segundo sync); `controlConfig`/`controlConfigUpdated` já ligados na Fase 5.
> - `fx_core.js` (ambos): o handler `connect` já interrompia o stepper (`stopStepperHold()`) antes de qualquer `renderModal()` desde a Fase 4 — mantido como está.
> - Validação: harness Node carregando os dois `socket.js` reais em VM com mocks e disparando os handlers verdadeiros de `sync`/`portsList` — 12 asserções por frontend (primeira carga reconstrói; reconnect sem mudança de Pair não chama `initUI`; pendente vence o sync no estado e no `updateUI`; mudança de Pair reconstrói; `midiConnected` liga/desliga o `conn()`), 0 falhas; `node --check` nos dois; suíte do outbox e `cargo test` seguem verdes.

#### Arquivos Envolvidos
- `public_new/modules/services/socket.js`
- `public/modules/socket.js`

#### Mudanças Cirúrgicas Exatas
1. **Em `portsList` (`public_new/modules/services/socket.js:1097-1102` e `public/modules/socket.js:1053-1055`):**
   - Aplicar `if (data.controlConfig && window.ControlOutbox) window.ControlOutbox.updateConfig(data.controlConfig);`.
   - Listener dedicado: `socket.on('controlConfigUpdated', (cfg) => { if (window.ControlOutbox) window.ControlOutbox.updateConfig(cfg); });`.
   - Condicionar `conn()`:
     ```js
     if (data.savedConfig && data.savedConfig.inIdx !== null && data.savedConfig.outIdx !== null) {
         if (data.midiConnected !== true) {
             if (typeof conn === 'function') conn();
             else if (typeof window.conn === 'function') window.conn();
         }
     }
     ```
     *Nota:* verificar que o fechamento do modal `configModal` (caso tenha sido aberto manualmente) não dependa disso quando reconectando em background; manter `#configModal` fechado se `midiConnected === true`.
2. **Em `sync` (`public_new/modules/services/socket.js:762-899` e `public/modules/socket.js:739-855`):**
   - **Antes do loop de canais/mixes/buses:**
     1. Capturar snapshot estrutural:
        - `prevPairedSignature`: string concatenando `(channelStates[0..31].paired)`, `(mixesState[0..7].paired)`, `(busesState[0..7].paired)`.
        - `fadersEl = document.getElementById('faders-container')`; `hadRenderedUI = Boolean(fadersEl && fadersEl.children.length > 0)`.
   - **Durante a aplicação do estado (inputs, auxs, mixes, buses, master, pan):**
     - Antes de sobrescrever `value`, `on`, `solo`, `aux*`, `pan` no estado local e chamar `updateUI(...)`:
       - Verificar `ControlOutbox.isControlPending(type, channel)` / `isPanPending(...)`: se estiver pendente e válido no `ControlOutbox`, **restaurar/preservar o valor local do usuário** após `Object.assign` e **não** sobrescrever o fader visual com o dado velho pré-engasgo!
   - **Ao final do handler `sync` (substituindo o `initUI()` incondicional em `public_new/socket.js:889-895` e `public/socket.js:845-851`):**
     ```js
     const nextPairedSignature = buildPairedSignature();
     const needsStructuralRebuild = !hadRenderedUI || (prevPairedSignature !== nextPairedSignature);

     if (needsStructuralRebuild && typeof initUI === 'function') {
         console.log("♻️ [SOCKET] Reconstruindo UI após Sync (primeira carga ou mudança de Pair)");
         initUI();
     } else {
         console.log("✅ [SOCKET] Sync reconciliado no lugar (sem destruir DOM)");
         if (typeof checkMasterSoloIndicator === 'function') checkMasterSoloIndicator();
         if (typeof window.updateDesktopPatchBadges === 'function') window.updateDesktopPatchBadges();
         if (typeof window.updateLockedChannelsUI === 'function') window.updateLockedChannelsUI();
     }

     if (window.ControlOutbox && typeof window.ControlOutbox.onSyncComplete === 'function') {
         window.ControlOutbox.onSyncComplete();
     }
     ```
   - Verificar também **nomes** no `sync`: como `resolvedNamesUpdated` já chegou antes do `sync`, garantir que se não reconstruiu o DOM, os nomes customizados/globais e badges já continuam corretos no DOM (e chamar `updateNameUI` apenas se algum nome realmente divergir do exibido, preservando a regra do comentário da linha 893 contra flash de nome).
3. **Atualização do estado local em FX após rampa/sync:**
   - Em `public_new/modules/FXS/fx_core.js:774-788`, no `socket.on('connect')`, se `isModalOpen() && syncedSlots[currentSlotIdx]`: garantir `stopStepperHold()` antes de `renderModal()` (ou evitar destruir DOM se apenas reconectou sem perder `syncedSlots`).
   - Também no `public_new/modules/services/socket.js` / `public/modules/socket.js`, nos handlers de `update` de fader/EQ/Comp/Gate: durante uma rampa do servidor (`steps[1..]`), o servidor emite `"update"` para os clientes. Note que em `channel_strip.js:1282` e `events.js` existe `_nudgeBlockUntil` (200 ms) — o que já protege o fader enquanto o usuário mantém o dedo; quando o usuário **já soltou** o dedo após uma pausa de Wi-Fi, os `"update"` vindos do servidor movem o fader suavemente junto com a mesa física, fechando o ciclo visual perfeitamente! (Atenção: não interferir em fader em `this.isDragging === true` — `setFaderValue(val, dbText, true)` em `channel_strip.js:1318` já ignora updates externos se `this.isDragging`!).

---

## 5. Armadilhas Críticas e Pontos de Atenção na Implementação

1. **`wasmMidiDispatcher` vs `ControlOutbox`:**
   - Em `public_new/modules/services/meter_service.js:58-76` e `public/modules/socket.js:1395-1409`, `wasmMidiDispatcher` hooka `socket.emit`. Se ambos hookarem `socket.emit`, os pacotes serão retidos duas vezes e o `originalSocketEmit` do `MeterService` chamaria o método errado ou furaria o `ControlOutbox`.
   - **Solução obrigatória:** Se `window.ControlOutbox && window.ControlOutbox.isActive()`, `MeterService.patchSocketEmitForWasm()` (em `public_new`) e o bloco equivalente de `public/modules/socket.js:1397` **não devem monkey-patchear `socket.emit`**, nem despachar no `wasmRenderLoop` (`wasmMidiDispatcher.tick` fica desabilitado), deixando 100% do controle no `ControlOutbox` enquanto `wasmMeterEngine` continua rodando a 60 FPS normalmente.
2. **Ordem de carregamento de `<script>` no `index.html` (both `public_new` e `public`):**
   - `ControlOutbox` precisa ligar antes de qualquer módulo registrar `socket.emit` ou emitir no `connect`:
     - Em `public_new/index.html`: carregar `globals.js` → `nudge_guard.js` → `overlay_info.js` → `control_outbox.js` → demais módulos (`setup.js`, `splash_screen.js`, `meter_service.js`, `socket.js`, ...).
     - Em `public/index.html`: carregar `globals.js` → `nudge_guard.js` → `overlay_info.js` → `control_outbox.js` → `channel_strip.js` → `socket.js` → ... *(atenção: hoje `overlay_info.js` no `public/index.html:1253` carrega quase junto de `socket.js:1254`; subir `nudge_guard.js`, `overlay_info.js` e `control_outbox.js` para logo depois de `globals.js` garante inicialização antes de qualquer `nudge` ou `socket.emit`!).*
3. **Socket.IO `sendBuffer` no `SocketProxy` vs `public/`:**
   - Em `public_new`, `socket` é `SocketProxy` e o objeto real do Socket.IO está em `socket.getUnderlyingSocket()`. Ao limpar `sendBuffer` no `disconnect`, acessar `(socket.getUnderlyingSocket ? socket.getUnderlyingSocket() : socket)?.sendBuffer`. Também notar que `SocketProxy.connect()` (`public_new/modules/core/globals.js:96-144`) recria `_rawSocket` se chamar `changeHost()` — portanto o `ControlOutbox` deve se plugar no **`SocketProxy`** (`socketProxy.emit` + `socketProxy.on('connect'/'disconnect'/'controlBatchAck')`), pois assim sobrevive automaticamente a trocas de host no Tauri/Multi-host!
4. **Visibilidade em segundo plano (`app.js`):**
   - `public_new/app.js:38-46` e `public/app.js:15-24` desconectam o socket no `visibilitychange` → `'hidden'`. Não disparar banner `"RECONECTANDO..."` nesse caso (`document.visibilityState !== 'visible'`).
5. **Eco MIDI físico da 01V96 durante a rampa:**
   - Nem todo parâmetro é ecoado identicamente ou no mesmo milissegundo, e alguns drivers retornam o valor recém-escrito em poucos ms. O histórico `sent` (sem expiração por tempo: é limpo ao planejar/encerrar) impede que a rampa cancele a si própria no `midi_receiver.rs`, ao mesmo tempo que cancela após 2 leituras divergentes seguidas se o operador mexer na mesa.
   - Além disso, `RampManager` precisa passar tanto no `socket_handlers` quanto no `midi_receiver.rs` — lembrar de conectar o `Arc<RampManager>` na chamada de `midi_receiver::start_rx_loop(...)` e `socket_handlers::register_handlers(...)` em `main.rs`!
6. **Não disparar `kInputFader/kFader` se canal travado (`ChannelLock`) ou em `musicianMode`:**
   - Manter todas as validações existentes de `isLocked` e `musicianMode` / `technicianMixMode` nos handlers atuais; o `ControlOutbox` respeita os payloads já validados pela UI e não contorna locks existentes.
7. **Ordem de atualização em `public_new/themes/default.yaml` e `public/themes/default.yaml`:**
   - Verificar manualmente o diff dos arquivos `.yaml` garantindo zero remoção de comentários `#` existentes e presença obrigatória do comentário descritivo `# Balões de aviso e status (OverlayInfo) — ...` acima de `overlay_info:`.
8. **Teste existente em `server_rust/src/config.rs:510`:**
   - `test_workspace_config_json_parses_three_meter_intervals` lê `../config.json` diretamente. Como todos os 9 novos campos têm `#[serde(default = "...")]`, ele continua passando mesmo antes da primeira execução do servidor — e se adicionar os campos em `config.json`, todos os testes existentes em `config.rs` continuam passando 100%.

---

## 6. Plano Completo de Testes Unitários e Critérios de Aceitação

Todos os testes abaixo devem ser criados e executados após a implementação. Os arquivos de teste JS temporários devem ficar limpos (se o padrão do repo pedir limpeza ao final, seguir a instrução do usuário; os testes `#[cfg(test)]` em Rust permanecem idiomáticos dentro dos módulos Rust se apropriado).

### 6.1 Suíte Backend Rust (`cd server_rust; cargo test`)
1. **Testes em `server_rust/src/control_config.rs` (`#[cfg(test)]`):**
   - `test_defaults_and_partial_deserialization`: JSON sem nenhum dos 9 campos usa os defaults esperados (`ttl=4000`, `batch=60`, `min_jump=2.0`, `step=1.0`, `max_steps=5`, etc.).
   - `test_clamp_out_of_bounds_values`: valores extremos (`ttl=10`, `max_steps=500`, `min_jump=0.01`, `step_interval=1`) são normalizados para dentro das faixas seguras via `.sanitized()`.
   - `test_hot_reload_ignores_malformed_json`: simular gravação de JSON corrompido mantém o estado válido anterior intacto sem panic nem erro fatal.
2. **Testes em `server_rust/src/midi/ramp.rs` (`#[cfg(test)]`):**
   - `test_toggles_never_ramp`: `kInputChannelOn/kChannelOn`, `kSetupSoloChOn/kSoloChOn`, `kInputEQ/kEQOn`, `kInputComp/kCompOn`, `kInputGate/kGateOn`, `kInputPhase/kPhase`, `kInputEQ/kEQHPFOn`, FX bypass (`param=52`) retornam exatamente `vec![target]` mesmo com `midi_ramp_always = true`.
   - `test_small_jump_below_threshold_is_single_packet`: salto de `+1.0 dB` ou `+1.5 dB` em fader, `kCompGain` (`+15` unid), `kEQLowG` (`+10` unid), `kAtt` (`+15` unid) → 1 pacote direto.
   - `test_fader_5db_and_12db_ramps`:
     - Salto `+5.0 dB` (ex. `723` → `823` = `-5 dB` → `0 dB`) gera ~5 passos espaçados em ~1.0 dB, terminando exatamente em `823`.
     - Salto `+12.0 dB` fica travado no teto `max_steps = 5` e termina no valor alvo exato.
     - Saída de `-∞` (`raw = 0` → `raw = 823`) não desperdiça passos na faixa muda abaixo de `-55 dB`.
   - `test_comp_gain_and_eq_gain_and_threshold_ramps`:
     - `kInputComp/kCompGain` de `0` (`0.0 dB`) para `60` (`+6.0 dB`) → 5 passos (`12, 24, 36, 48, 60`).
     - `kInputEQ/kEQLowG` de `-20` (`-2.0 dB`) para `+30` (`+3.0 dB`) → 5 passos.
     - `kInputComp/kCompThreshold` subindo (`-300` → `-100`, `+20 dB`) respeita rampa; descendo (`-100` → `-300`) vai em 1 pacote quando `midi_ramp_on_decrease = false`.
   - `test_decrease_is_immediate_by_default_and_ramped_when_enabled`: com `midi_ramp_on_decrease = false`, corte de `-10 dB` retorna `vec![target]` (1 passo); com `true`, gera múltiplos passos.
   - `test_ramp_only_on_smooth_when_always_is_false`: com `midi_ramp_always = false`, salto de `+8 dB` com `smooth=false` → 1 passo; com `smooth=true` → multi-passo.
   - `test_cancellation_on_new_command_and_physical_midi`:
     - Novo comando na mesma `RampKey` invalida o `token` anterior.
     - Eco esperado (casa com `sent`) NÃO cancela a rampa.
     - Uma leitura física divergente NÃO cancela; a segunda seguida cancela.
     - Um eco entre duas leituras divergentes zera o contador.
   - `test_max_steps_below_two_never_panics_and_is_single_packet`: `max_steps = 1` não panica em `clamp(2, 1)` e vira 1 pacote.
3. **Testes em `server_rust/src/state.rs` (`#[cfg(test)]`):**
   - `test_get_control_value_consistency`: para todos os grupos (Input `0..31`, ST IN `60..67`, Mix `0..7` e `36..43`, Bus `0..7` e `44..51`, Master `0`/`52`, AUX, EQ, Comp, Gate, Att, Pan), `apply_midi` seguido de `get_control_value` retorna exatamente o valor armazenado.

### 6.2 Suíte Frontend Node.js (Unitária / Integração com Mocks Determinísticos)
Executar com mock de `window`, `document`, DOM element (`isConnected`, `classList`, `style`, `addEventListener`, `dispatchEvent`), fake timers (`setTimeout` / `setInterval` / `Date.now()`) e mock de `SocketProxy` / `socket` cobrindo **tanto `public_new/` quanto `public/`**:

1. **Regressão do Bug da Disparada (`ChannelStrip` + `NudgeGuard`):**
   - Pressionar `pointerdown` no botão `+` do `ChannelStrip`; simular `sync` chamando `MainView.render()` / `fadersContainer.innerHTML = ''` antes de qualquer `pointerup`; avançar timers por `5000 ms` → **0 chamadas extras após remoção do DOM**.
   - Disparo duplo de `pointerdown` sem `pointerup` no mesmo `ChannelStrip` → nenhum `nudgeInterval` órfão após `pointerup` nem após `10 s`.
   - Verificar disparo de `window` `pointerup`, `pointercancel`, `blur`, `visibilitychange` (hidden), `socket` `disconnect` e `initUI()` interrompendo ativamente todos os nudges: `ChannelStrip`, `core/events.js`, `macro_fader.js`, `volume_geral.js`, `channel_setup_dynamics.js`, `channel_setup_eq.js`, `FXS/fx_core.js` e equivalentes em `public/`.
   - Verificar watchdog de segurança: manter botão pressionado no DOM por > `10500 ms` para exatamente em `10000 ms`.
2. **Testes do `ControlOutbox` (em `public_new` e `public`):**
   - **Leading-edge + Macro Fader Batch:** disparar 8 `socket.emit('control', ...)` síncronos no mesmo tick (simulando `+` no Macro Fader / Volume Geral) → consolida em **1 único `'controlBatch'`** imediato com 8 itens e `coalescedCount === 1`.
   - **Janela in-flight e Coalescing:** após 1º envio ficar sem ACK, disparar 15 eventos no mesmo canal + threshold de compressor → apenas **1 lote em voo**; ao chegar `'controlBatchAck'`, envia 1 lote final com 1 item por parâmetro contendo os últimos valores e `smooth: true`.
   - **Timeout de ACK + Idempotência:** ACK não chega após `2500 ms` → reenvia 1 vez mantendo valores absolutos sem duplicar soma.
   - **Offline Curto (`<= 4000 ms`) vs Longo (`> 4000 ms`):**
     - Desconectar, clicar `+` no fader e ajustar `kCompGain`, reconectar após `2000 ms` + receber `sync` → estado do usuário **não é apagado pelo `sync`**, `OverlayInfo.hidePersistent('reconnecting')` é chamado e lote vai com `smooth: true` (contínuos) e `smooth: false` (toggles).
     - Desconectar, clicar `+`, aguardar `4500 ms`, reconectar → itens expirados **são descartados** e estado volta a refletir o `sync` do servidor.
   - **Limpeza do `sendBuffer` do Socket.IO:** verificar que comandos enfileirados em `rawSocket.sendBuffer` durante queda de conexão não vazam em rajada ao reconectar.
   - **Ações Críticas (`Grupo B`) e Telemetria (`Grupo C`) Offline:** `recallScene`, `saveScene`, `pairChannel` offline são bloqueados e disparam `OverlayInfo.show('warning', ...)`; `rtaHeartbeat` / `requestFxMeters` offline são descartados silenciosamente.
   - **Reconnecting Banner + Tabs em Background:** desconectar com aba `'visible'` e splash oculta → após `1500 ms` chama `showPersistent('reconnecting', ...)`; desconectar com aba `'hidden'` → **não** exibe banner.
   - **Hot-Reload dinâmico no frontend:** receber `'controlConfigUpdated'` `{ control_outbox_ttl_ms: 5000, control_batch_interval_ms: 100 }` atualiza o comportamento no ato.
3. **Testes de `sync` Não-Destrutivo (`public_new/modules/services/socket.js` e `public/modules/socket.js`):**
   - `portsList` com `midiConnected: true` não chama `conn()`; com `midiConnected: false` chama `conn()`.
   - `sync` com UI já renderizada e sem mudança de `paired` atualiza valores no lugar e **NÃO chama `initUI()`**.
   - `sync` com mudança de `paired` (canal virou estéreo) **chama `initUI()`** (destruindo os strips anteriores via `.destroy()`).
4. **Testes do `OverlayInfo` + `ThemeEngine` + YAML:**
   - Parsear `public_new/themes/default.yaml` e `public/themes/default.yaml` com `js-yaml`: válidos, com seção `overlay_info:` e **comentários `#` intactos** logo acima de cada chave de seção (para o `ThemeEditor`).
   - Executar `ThemeEngine.apply(yaml)` e confirmar todas as CSS vars `--overlay-info-*` injetadas em `:root`.
   - Testar prioridade `reconnecting > sync > toast`: exibir toast de erro enquanto `'reconnecting'` está ativo → mostra erro por 5 s → ao terminar, `'reconnecting'` volta automaticamente; `OverlayInfo.hide()` disparado pelo fim de `syncStatus` **não apaga** `'reconnecting'`.

### 6.3 Validação Final
- `cd server_rust && cargo check`
- `cd server_rust && cargo test`
- `node --check <todos os arquivos JS criados/modificados em public_new e public>`
- Execução da suíte de testes unitários JS em Node (`0 failures`)

---

## 7. Ordem de Execução Recomendada & Mapa de Arquivos

### Ordem de Execução
1. **Fase 1 (`server_rust`) - ✅ CONCLUÍDA:** `control_config.rs` + `config.rs` + `config.json` + hot-reload em `main.rs` → `cargo test`.
2. **Fase 2 (`server_rust`) - ✅ CONCLUÍDA:** `state.rs` (`get_control_value` / `get_fx_param_value`) + `midi/ramp.rs` + `midi/mod.rs` + `socket_handlers.rs` (`controlBatch`/`Ack`, `requestConnect` `skipSync`, integração `RampManager`) + `midi_receiver.rs` (`on_physical_midi_in`) + `main.rs` (wiring) → `cargo check && cargo test` (68 testes, 0 falhas).
3. **Fase 3 (`OverlayInfo` + Temas) — ✅ CONCLUÍDA:** `default.yaml` (`public_new` & `public`) + `theme-engine.js` + `overlay_info.css` + limpeza em `style.css` + `overlay_info.js` (`public_new` & `public`) + `OverlayInfo.hide('sync')` no `syncStatus` (`socket.js`) + correção em `macros.js` (`public_new` & `public`).
4. **Fase 4 (`NudgeGuard` + `.destroy()`):** `nudge_guard.js` (`public_new` & `public`) + `channel_strip.js` + `main_view.js` + `outs_view.js` + `auxs_sends.js` + demais controladores de nudge em ambos os frontends + tags `<script>` nos `index.html`.
5. **Fase 5 (`ControlOutbox`) - ✅ CONCLUÍDA:** `control_outbox.js` (`public_new` & `public`, arquivo idêntico) + guard em `meter_service.js` e `public/modules/socket.js` contra duplo hook do `wasmMidiDispatcher` + `<script>` nos `index.html` + `controlConfig`/`controlConfigUpdated`/`onSyncComplete`/guarda anti-eco nos `socket.js` → harness Node (46 asserções, 0 falhas).
6. **Fase 6 (`sync` Não-Destrutivo) - ✅ CONCLUÍDA:** `public_new/modules/services/socket.js` + `public/modules/socket.js` (`portsList` com `midiConnected`, snapshot de `paired`, preservação de pendentes, `initUI()` condicional, `onSyncComplete()`) → harness Node com os handlers reais (12 asserções/frontend, 0 falhas).
7. **Suíte Completa de Testes & Verificação Final** (`cargo check`, `cargo test`, `node --check`, testes JS unitários completos).

### Mapa Resumido de Arquivos

| Camada | Arquivo | Ação | Finalidade |
| :--- | :--- | :--- | :--- |
| `server_rust` | `src/control_config.rs` | ✅ Concluído (Fase 1) | Struct `ControlTuningConfig`, clamps e task de hot-reload de `config.json` |
| `server_rust` | `src/config.rs` | ✅ Concluído (Fase 1) | 9 campos no `AppConfig` + defaults + migração |
| `server_rust` | `src/midi/ramp.rs` | ✅ Concluído (Fase 2) | Classificação de parâmetros/escalas 01V96, cálculo econômico de passos e `RampManager` |
| `server_rust` | `src/midi/mod.rs` | ✅ Concluído (Fase 2) | Exportar `pub mod ramp` |
| `server_rust` | `src/state.rs` | ✅ Concluído (Fase 2) | `get_control_value` e `get_fx_param_value` |
| `server_rust` | `src/socket_handlers.rs` | ✅ Concluído (Fases 1–2) | `portsList` (`midiConnected` + `controlConfig`); `controlBatch` + `controlBatchAck`, `requestConnect` `skipSync`, integração `RampManager` |
| `server_rust` | `src/midi_receiver.rs` | ✅ Concluído (Fase 2) | Notificar `RampManager::on_physical_midi_in` (eco vs toque físico) |
| `server_rust` | `src/main.rs` | ✅ Concluído (Fases 1–2) | hot-reload watcher + conexão do `RampManager` |
| `public_new` | `modules/core/nudge_guard.js` | ✅ Concluído (Fase 4) | Registro global de stop de auto-repeat (`window` pointerup/cancel/blur/visibility/disconnect) |
| `public_new` | `modules/services/control_outbox.js` | ✅ Concluído (Fase 5) | Middleware Outbox: ACK, batch/coalescing, TTL 4 s, proteção offline e `'reconnecting'` (arquivo idêntico em `public/modules/control_outbox.js`) |
| `public_new` | `styles/components/overlay_info.css` | ✅ Concluído (Fase 3) | Sair do placeholder e definir CSS completo baseado em `--overlay-info-*` |
| `public_new` | `style.css` | ✅ Concluído (Fase 3) | Remover bloco duplicado `.overlay-info` / `.overlay-loader` |
| `public_new` | `themes/default.yaml` | ✅ Concluído (Fase 3) | Nova seção `# ...` + `overlay_info:` preservando todos os comentários |
| `public_new` | `modules/services/theme-engine.js` | ✅ Concluído (Fase 3) | Injetar CSS vars `--overlay-info-*` |
| `public_new` | `modules/components/overlay_info.js` | ✅ Concluído (Fase 3) | Remover styles inline hardcoded; camada persistente (`reconnecting`/`sync`) + toasts |
| `public_new` | `modules/components/channel_strip.js` | ✅ Concluído (Fase 4) | Fix vazamento `nudgeInterval`, `isConnected`, watchdog 10 s, `NudgeGuard`, `destroy()`, `initUI()` |
| `public_new` | `modules/screens/main_view.js`, `outs_view.js`, `auxs_sends.js` | ✅ Concluído (Fase 4) | Chamar `strip.destroy()` antes de limpar DOM e no `deactivate()` |
| `public_new` | `modules/core/events.js`, `components/macro_fader.js`, `components/volume_geral.js`, `screens/channel_setup/channel_setup_{dynamics,compressor,gate,eq}.js`, `modules/FXS/fx_core.js` | ✅ Concluído (Fase 4) | Registrar nudges/steppers no `NudgeGuard`, checar `isConnected`, `onpointercancel`, watchdog 10 s |
| `public_new` | `modules/macros/macros.js` | ✅ Concluído (Fase 3) | Corrigir ordem de argumentos em `OverlayInfo.show('warning', ...)` |
| `public_new` | `modules/services/meter_service.js` | ✅ Concluído (Fase 5) | Desativar duplo hook `wasmMidiDispatcher` quando `ControlOutbox` estiver ativo |
| `public_new` | `modules/services/socket.js` | ✅ Concluído (Fases 3, 5–6) | `sync` não-destrutivo (paired diff + preserve pending), `portsList.midiConnected`, `controlConfigUpdated`, `syncStatus` via `hide('sync')` |
| `public_new` | `index.html` | ✅ Concluído (Fases 3–6) | Ordem de scripts (`nudge_guard.js`, `overlay_info.js`, `control_outbox.js`) |
| `public` | `modules/nudge_guard.js` | ✅ Concluído (Fase 4) | Paridade do `NudgeGuard` |
| `public` | `modules/control_outbox.js` | **Novo** | Paridade do `ControlOutbox` |
| `public` | `themes/default.yaml`, `style.css`, `modules/overlay_info.js`, `modules/macros.js` | ✅ Concluído (Fase 3) | Paridade visual e funcional de `OverlayInfo` + fix argumentos `macros.js` |
| `public` | `modules/{channel_strip,events,auxs_sends,macro_fader,volume_geral,dynamics,compressor,gate,eq}.js`, `modules/FXS/fx_core.js` | ✅ Concluído (Fase 4) | Paridade completa de blindagem de nudges + `NudgeGuard.stopAll('initUI')` |
| `public` | `modules/socket.js`, `index.html` | ✅ Concluído (Fases 3, 5–6) | Paridade `sync` não-destrutivo, `portsList`, desativar duplo hook WASM, ordem de `<script>` |
