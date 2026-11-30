# Relatório técnico: investigação e auditoria completa de falso sync (`REGIS` / Cena 12)

**Data original:** 29/11/2026  
**Revisão e auditoria profunda (v2.0):** 29/11/2026  
**Escopo auditado:** `server_rust`, `midi_common`, `remote_midi_server`, `public`, `public_new` e logs MIDI (`log/server_rust_log.txt`, `log/monitor_METERS_log.txt`, `log/monitor_log(sincronização inicial).txt`)  
**Status:** Auditoria cruzada concluída — arquitetura de correção definitiva especificada (aguardando autorização para implementação)

---

## 1. Resumo executivo

Ao carregar a cena física 12 (associada à Custom Scene `REGIS`) após ~5h42min de uptime do servidor (`02:28:58Z` → `08:11:49Z`), o `SyncManager` despejou **3.096 requisições SysEx em menos de 0,6 segundo (~5.734 req/s)** em vez dos ~31 segundos esperados (`10ms` por pacote). A Yamaha 01V96 processou apenas os primeiros canais (até `CH4`), teve seu buffer de recepção saturado/sobrescrito pelo último pacote do lote (`FX Slot 3, param 0x34`) — respondendo **2.753 vezes seguidas** a esse único parâmetro — e o servidor declarou sincronização concluída (`syncStatus: { active: false }`) com ~90% do `GlobalState` preso nos parâmetros antigos da Cena 2.

Uma segunda auditoria completa em todo o repositório (combinando inspeção manual de ponta a ponta + agente investigador autônomo em loop) **confirmou integralmente as 5 causas do diagnóstico inicial**, refinou **4 nuances matemáticas e de protocolo críticas** (que evitam armadilhas na implementação da correção) e revelou **12 problemas adicionais** que haviam ficado de fora do primeiro levantamento — incluindo **outros mecanismos independentes capazes de causar Falso Sync** no backend e no frontend.

### 1.1. Causas originais (confirmadas e refinadas)

| # | Severidade | Arquivo / Módulo | Diagnóstico confirmado e refinamento da auditoria v2.0 |
|---|---|---|---|
| **1** | **Crítica** | `network/connection.rs` + `midi/scheduler.rs` | Fila `q2` (meters) cresce sem limite (`+172,7 pkt/s` líquidos → ~3,54M itens / ~84 MB após 5h42min) e usa `Vec::remove(0)` ($O(N)$), degradando o tick acima de `10ms`. **Refinamento:** só remover a linha duplicada (`318–320`) reduz para `8 pkt / 33ms = 242,4 pkt/s` (`+142,4 pkt/s` líquidos — ainda infinito), além de `connection.rs:316, 319, 323` enviarem 3 pacotes com seções inválidas (`127` e `26`). |
| **2** | **Crítica** | `midi/scheduler.rs` | `tokio::time::interval(10ms)` usa o modo padrão `MissedTickBehavior::Burst`, acumulando dezenas de milhares de ticks atrasados durante a última ~1h+ de degradação de `q2` e disparando todos os `3.184` pacotes de `q1` em rajada com `0ms` de intervalo. |
| **3** | **Alta** | `network/sync_manager.rs` | `sched.state.lock().await` é mantido preso durante `io.emit().await` e `sleep(25ms).await` nos 62 chunks (`761–775`, ~1,68s) **e também** no loop de drenagem subsequente (`781–803`, a cada 200ms durante todo o sync). |
| **4** | **Alta** | `network/sync_manager.rs` + `midi/protocol.rs` | Critério de término verifica apenas `q0.len() + q1.len() == 0` + `sleep(3s)`. **Refinamento crítico:** dos `3.096` requests atuais, **pelo menos 17 nunca recebem resposta da 01V96** (`1` `stop_request` + `16` requests `kSetupSoloChOn` de AUX/BUS corrompidos em `protocol.rs:182–238`), de modo que esperar 100% de respostas sem corrigir o protocolo travaria o sync. |
| **5** | **Média** | `socket_handlers.rs` + `sync_manager.rs` | `q2` não é limpa no `recallScene` / `fire_*`; `fire_params_only` dispara duas tasks concorrentes com 64 `stop_request` + 24 leituras duplicadas (`88` pacotes extras); `force_names = false` em `recallScene` (`825`) contradiz o comentário (`818`) e pula leitura/aplicação de nomes físicos. |

### 1.2. Novos problemas descobertos na varredura completa ("o que havia ficado para trás")

| # | Severidade | Camada / Arquivo | Problema descoberto |
|---|---|---|---|
| **N1** | **Crítica** | `midi/sync_counter.rs` + `scheduler.rs:159` + `midi_receiver.rs:89` | **`SyncCounter` descarta pacotes RX reais da mesa:** todo envio `0x10` (fader, EQ, pan, `recallScene`, `focusFxSlot`, `SyncNames`) incrementa o contador, mas a 01V96 **não ecoa writes `0x10`**. `should_ignore()` engole cegamente os próximos `N` pacotes recebidos (respostas de sync, acks de `FX SYNC` após `SyncNames` enviar 56–328 pacotes `0x10`, e notificações físicas). |
| **N2** | **Crítica** | `socket_handlers.rs:718–825` + `midi_receiver.rs:418` + `sync_manager.rs:70, 277` | **Segundo vetor de Falso Sync por concorrência:** se `recallScene` ou `PhysicalSceneRecall` ocorrer enquanto `is_syncing == true`, o SysEx muda a cena na mesa física imediatamente, mas `fire_params_only`/`fire` dá `return` silencioso sem sincronizar a nova cena. Há ainda uma janela cega de `3,2s` antes de `is_syncing = true` no `recallScene`, e `PhysicalSceneRecall` re-lê todas as 99 cenas sem aplicar Custom Scene. |
| **N3** | **Crítica** | `sync_manager.rs:908–1016` + `protocol.rs:8, 1109, 1121, 1172` | **Colisão entre `FX SYNC` e Sync principal + bug de parser em `element=7`:** `is_syncing` vira `false` antes do `FX SYNC` (~16–30s com `OUTPUT_PATCH_ACTIVE = true` global); um novo sync nesse período classifica `kChannelInput` (`el=1`) e `kInsertIn` (`el=2`) como `FxOutputUpdate`. Além disso, `protocol.rs:1172` não checa `is_output_patch_active()` para `element=7`, corrompendo `kBusInsertIn` como `FxOutputUpdate` em todo sync. |
| **N4** | **Crítica** | `public/modules/socket.js:710–723` + `public_new/.../socket.js:729–742` | **Falso Sync Visual no Modo Músico / Técnico Mix:** no `socket.on('sync')`, se um envio AUX vier `0` (`-∞`) ou `false` (OFF) na nova cena e era `> 0` / `true` na cena anterior, o frontend **restaura forçadamente o valor antigo**, impedindo que canais zerados ou mutados no AUX atualizem ao trocar de cena. |
| **N5** | **Alta** | `fx_core.js:406–442` + `dynamics.js:64–70` + `socket_handlers.rs:635, 2545, 2561` | **Inundação de `q0` pelo frontend mesmo durante Sync:** `requestFxMeters` enfileira `11` pacotes a cada `120ms` = **`91,7 pkt/s` por cliente na prioridade `0` (`q0`)** (consumindo >91% da vazão total do scheduler e estrangulando `q1`!), `focusFxSlot` envia write `0x10` a cada `2s` (incrementando `sync_counter`) e `requestDynamics` injeta `20 pkt/s` em `q0` + reemite `dynamicsState` antigo a cada `100ms`. |
| **N6** | **Alta** | `state.rs:1171` + `name_resolver.rs:112` + `sync_manager.rs:440` | **Corrupção ativa dos nomes físicos de `ST IN 1–4`:** `state.rs` grava nomes de `ST IN` nos índices pares `32, 34, 36, 38`, mas `name_resolver` e `sync_manager` leem `32, 33, 34, 35`, enviando `56` pacotes a cada sync (`force_names = true`) que sobrescrevem os visores de `ST IN` na mesa com `"CH34"`, `"CH36"`, `"CH38"`, `"CH40"` (comprovado em `log/server_rust_log.txt:354–361`). |
| **N7** | **Alta** | `sync_manager.rs:480–503` + `socket_handlers.rs:2448` + `state.rs:1008` | **Lacunas de estado no Sync / Recall:** todas as chaves `kSTIn*` em `sync_manager.rs:480–503` inexistem em `dictionary.json` (deixando AUX Sends, Bus/Stereo Assign e Pair de `ST IN 1–4` sem sync); `state.fx_params` nunca é limpo ao trocar de cena se o ID do algoritmo coincidir, servindo parâmetros de FX da cena anterior. |
| **N8** | **Alta** | `main.rs:267–282` + `boot.rs:64` + `connection.rs:401` | **Ordem invertida no boot descarta pacotes do início do Sync:** `boot::initialize_midi` aguarda os `5,5s` de cooldown e dispara `SyncManager::fire` **antes** de `midi_receiver::start_rx_loop` iniciar (`main.rs:271`), fazendo o sinal `FLUSH` (`0xFF 0xFE 0xFD`) esvaziar `midi_in_rx` ~`21ms` **após** o sync já ter enviado `edit_buffer` e `scene_id_req1/2` (`log/server_rust_log.txt:98–105`). |
| **N9** | **Alta** | `midi_receiver.rs:108–139, 250–283, 286–565` | **Contenção de `GlobalState` + bloqueio de `FxLibraryRecall` + flood WS:** write lock global adquirido em cada pacote de meter (no-op) e mantido durante `.await` (`311, 472, 514, 518, 523`); bloco `0x7F 0x50` duplicado (`250–283` morto) intercepta `action == 0x04` impedindo `FxLibraryRecall`; ~3.000 eventos `update` individuais emitidos durante sync; `meterDataRaw` emitido sem throttle/guarda e `meterData` legado emitido sem consumidores no frontend. |
| **N10** | **Alta** | `midi/engine.rs:60–66, 96, 101` + `connection.rs:421–447` | **Reconexão USB-MIDI quebrada:** `connect_ports` retorna `"Already connected"` sem reabrir handles `midir` mortos porque `current_in_idx`/`current_out_idx` nunca voltam para `-1`; `handle_disconnection` apaga o `stop_request` recém-enfileirado com `clear(None)` na linha seguinte e aborta a própria task no modo remoto. |
| **N11** | **Alta** | `midi/remote_client.rs:112–155` + `remote_midi_server/src/main.rs` + `framing.rs` | **Vazamento de task e lock eterno no Remote MIDI:** `tokio::select!` não dá `.abort()` na task irmã (`tx_task` zumbi mantém `midi_out_rx.lock().await` preso na reconexão); `midi_out_tx` acumula 4.096 pacotes velhos offline; falta `TCP_NODELAY`; `remote_midi_server` envia heartbeat mesmo com USB desconectado (e watchdog fica desligado no cliente). |
| **N12** | **Média** | `main.rs:77, 86` + `socket_handlers.rs:219` + `config.rs` + `env_config.rs` + `monitoring.rs` | **I/O bloqueante no Tokio e colaterais:** `require_setup` lê `.env` do disco de forma síncrona em cada mensagem `control` de fader (~100x/s); `File::create("server_rust_log.txt")` trunca o log a cada restart e faz `WriteFile` síncrono nas worker threads; `write_env_map_to` apaga `GITHUB_TOKEN`; `4` chaves de delay do `config.json` são ignoradas (hardcoded); `MonitoringManager::start_standalone` vaza threads `cpal` ao reiniciar rápido. |

---

## 2. Log registrado no incidente original

*(Nota de preservação forense: como `server_rust/src/main.rs:77` abre `log/server_rust_log.txt` com `std::fs::File::create`, truncando o arquivo a cada inicialização, os recortes abaixo preservam o registro exato da sessão `02:28:58Z` → `08:11:59Z`; o log subsequente em disco, iniciado às `19:49:59Z`, confirmou de forma independente a contagem de `3.376` requests no boot, a drenagem saudável de `20 req / 200ms` e a corrupção de nomes de `ST IN` nas linhas `354–361`.)*

### 2.1. Recorte enviado no relato

```text
;2026-11-29T08:11:41.382560Z  INFO server_rust::socket_handlers: SCENE Comando recebido: SALVAR Cena 2
2026-11-29T08:11:41.389415Z  INFO server_rust::socket_handlers: [TIMING] store enqueue: 6.4042ms
2026-11-29T08:11:41.390197Z  INFO server_rust::socket_handlers: [TIMING] nome igual a cena ativa, sem delays: 7.1911ms
2026-11-29T08:11:41.391732Z  INFO server_rust::socket_handlers: SCENE Cena 2 salva com sucesso (total: 8.7206ms)
2026-11-29T08:11:41.946594Z  WARN server_rust::midi_receiver: 🔔 [FX] Notification detected: pkt=F0 43 10 3E 7F 50 20 00 02 00 00 00 00 00 F7
2026-11-29T08:11:42.448015Z  INFO server_rust::midi_receiver: 🔄 [FX] Re-querying FX types after notification...
2026-11-29T08:11:42.448426Z  INFO server_rust::midi_receiver: 🔄 [FX] Sending FX type query for slot 0
2026-11-29T08:11:42.750745Z  INFO server_rust::midi_receiver: 🔄 [FX] Sending FX type query for slot 1
2026-11-29T08:11:43.011538Z  INFO server_rust::midi_receiver: 🎵 [FX] Slot 0 → id=49 name=M.Band Dyna.
2026-11-29T08:11:43.062202Z  INFO server_rust::midi_receiver: 🔄 [FX] Sending FX type query for slot 2
2026-11-29T08:11:43.327093Z  INFO server_rust::midi_receiver: 🎵 [FX] Slot 1 → id=7 name=Mono Delay
2026-11-29T08:11:43.364333Z  INFO server_rust::midi_receiver: 🔄 [FX] Sending FX type query for slot 3
2026-11-29T08:11:43.620488Z  INFO server_rust::midi_receiver: 🎵 [FX] Slot 2 → id=49 name=M.Band Dyna.
2026-11-29T08:11:43.938968Z  INFO server_rust::midi_receiver: 🎵 [FX] Slot 3 → id=56 name=Equalizer601
2026-11-29T08:11:49.694064Z  INFO server_rust::socket_handlers: SCENE Comando recebido: RECALL Cena 12
2026-11-29T08:11:50.270237Z  WARN server_rust::midi_receiver: 🔔 [FX] Notification detected: pkt=F0 43 10 3E 7F 50 00 00 0C 00 00 00 00 00 F7
2026-11-29T08:11:50.771665Z  INFO server_rust::midi_receiver: 🔄 [FX] Re-querying FX types after notification...
2026-11-29T08:11:50.772009Z  INFO server_rust::midi_receiver: 🔄 [FX] Sending FX type query for slot 0
2026-11-29T08:11:51.073926Z  INFO server_rust::midi_receiver: 🔄 [FX] Sending FX type query for slot 1
2026-11-29T08:11:51.342164Z  INFO server_rust::midi_receiver: 🎵 [FX] Slot 0 → id=49 name=M.Band Dyna.
2026-11-29T08:11:51.387210Z  INFO server_rust::midi_receiver: 🔄 [FX] Sending FX type query for slot 2
2026-11-29T08:11:51.638871Z  INFO server_rust::midi_receiver: 🎵 [FX] Slot 1 → id=7 name=Mono Delay
2026-11-29T08:11:51.699097Z  INFO server_rust::midi_receiver: 🔄 [FX] Sending FX type query for slot 3
2026-11-29T08:11:51.956747Z  INFO server_rust::midi_receiver: 🎵 [FX] Slot 2 → id=49 name=M.Band Dyna.
2026-11-29T08:11:52.261463Z  INFO server_rust::midi_receiver: 🎵 [FX] Slot 3 → id=56 name=Equalizer601
2026-11-29T08:11:52.711299Z  INFO server_rust::socket_handlers: [CUSTOM] recallScene: custom scene 'REGIS' (id=12) encontrada com 41 canais
2026-11-29T08:11:52.916473Z  INFO server_rust::network::sync_manager: 📦 [Sync] 3096 requests preparados. Enfileirando em lote...
2026-11-29T08:11:52.916919Z  INFO server_rust::network::sync_manager: 📦 [Sync] Primeiros 5 requests:
2026-11-29T08:11:52.917132Z  INFO server_rust::network::sync_manager: 📦 [Sync]   [0] 12 bytes: F0 43 30 3E 0D 21 7F 00 00 00 00 F7
2026-11-29T08:11:52.917314Z  INFO server_rust::network::sync_manager: 📦 [Sync]   [1] 10 bytes: F0 43 30 3E 0D 03 0C 00 00 F7
2026-11-29T08:11:52.917555Z  INFO server_rust::network::sync_manager: 📦 [Sync]   [2] 10 bytes: F0 43 30 3E 0D 03 0C 01 00 F7
2026-11-29T08:11:52.917795Z  INFO server_rust::network::sync_manager: 📦 [Sync]   [3] 10 bytes: F0 43 30 3E 7F 01 1B 00 00 F7
2026-11-29T08:11:52.918060Z  INFO server_rust::network::sync_manager: 📦 [Sync]   [4] 10 bytes: F0 43 30 3E 7F 01 1B 00 01 F7
2026-11-29T08:11:52.918340Z  INFO server_rust::network::sync_manager: 📦 [Sync] CH1 fader request: 10 bytes: F0 43 30 3E 7F 01 1C 00 00 F7
2026-11-29T08:11:52.918691Z  INFO server_rust::network::sync_manager: 📦 [Sync] CH1 on request: 10 bytes: F0 43 30 3E 7F 01 1A 00 00 F7
2026-11-29T08:11:54.796585Z  INFO server_rust::network::sync_manager: ⏳ [Sync] Aguardando 1975 requests na fila...
2026-11-29T08:11:54.998182Z  INFO server_rust::network::sync_manager: ⏳ [Sync] Aguardando 819 requests na fila...
DEBUG kInsertIn: param_lsb=0 val=0 bytes=[0, 0, 0, 0]
DEBUG kInsertIn: param_lsb=1 val=0 bytes=[0, 0, 0, 0]
DEBUG kInsertIn: param_lsb=2 val=0 bytes=[0, 0, 0, 0]
DEBUG kInsertIn: param_lsb=3 val=0 bytes=[0, 0, 0, 0]
2026-11-29T08:11:56.044508Z  INFO server_rust::midi_receiver: 🎵 [FX PARAM] Slot 3 param=0x34 (52) val=0
... [repetido 2.753 vezes] ...
```

### 2.2. Continuação extraída da sessão do incidente (linhas 6490–9245)

A mensagem `🎵 [FX PARAM] Slot 3 param=0x34 (52) val=0` repetiu-se **2.753 vezes consecutivas** entre `08:11:56.044Z` (linha 6492) e `08:11:59.584Z` (linha 9244), enquanto o `SyncManager` declarou a sincronização concluída no meio dessa enxurrada às `08:11:58.234Z` (linha 8194):

```text
6490: 2026-11-29T08:11:54.796809Z  INFO server_rust::network::sync_manager: ⏳ [Sync] Aguardando 1975 requests na fila...
6491: 2026-11-29T08:11:54.998385Z  INFO server_rust::network::sync_manager: ⏳ [Sync] Aguardando 819 requests na fila...
6492: 2026-11-29T08:11:56.044792Z  INFO server_rust::midi_receiver: 🎵 [FX PARAM] Slot 3 param=0x34 (52) val=0
... [2.753 linhas idênticas de Slot 3 param=0x34 (52) val=0] ...
8175: 2026-11-29T08:11:58.222603Z  INFO server_rust::network::sync_manager: 🔍 [SYNC-FINAL] CH1: fader=0, on=false, solo=false, pan=0, att=-387, eq.on=true, paired=false, paired_with=None, pair_source=None
8176: 2026-11-29T08:11:58.222780Z  INFO server_rust::network::sync_manager: 🔍 [SYNC-FINAL] CH2: paired=false, paired_with=None, pair_source=None
8177: 2026-11-29T08:11:58.222917Z  INFO server_rust::network::sync_manager: 🔍 [SYNC-FINAL] JSON size: 53014 bytes, channels count: 40
8194: 2026-11-29T08:11:58.234089Z  INFO server_rust::network::sync_manager: ✅ [SyncManager] Sincronizacao concluida!
... [mais ~1.050 linhas de Slot 3 param=0x34 (52) val=0 continuando até 08:11:59.584Z] ...
9244: 2026-11-29T08:11:59.584939Z  INFO server_rust::midi_receiver: 🎵 [FX PARAM] Slot 3 param=0x34 (52) val=0
9245: 2026-11-29T08:11:59.735970Z  INFO server_rust::network::sync_manager: 🔄 [FX SYNC] FASE 1: FX Inputs (modo batch, 150ms throttle)
```

Compare com o sync saudável do **boot** (`20 requests` drenados a cada `200ms` = `10ms` por pacote, levando ~34 segundos, reproduzido de forma idêntica em `log/server_rust_log.txt:162–365`):

```text
162: 2026-11-29T19:50:14.038592Z  INFO server_rust::network::sync_manager: 📦 [Sync] 3376 requests preparados. Enfileirando em lote...
173: 2026-11-29T19:50:16.075092Z  INFO server_rust::network::sync_manager: ⏳ [Sync] Aguardando 3169 requests na fila...
174: 2026-11-29T19:50:16.276515Z  INFO server_rust::network::sync_manager: ⏳ [Sync] Aguardando 3149 requests na fila...
...
353: 2026-11-29T19:50:47.745582Z  INFO server_rust::network::sync_manager: ⏳ [Sync] Aguardando 2 requests na fila...
365: 2026-11-29T19:50:50.981349Z  INFO server_rust::network::sync_manager: ✅ [SyncManager] Sincronizacao concluida!
```

---

## 3. Análise detalhada da causa raiz do incidente (validada e refinada)

### 3.1. Crescimento infinito de `q2` (Meters) + `Vec::remove(0)` $O(N)$ + pacotes inválidos

Em `server_rust/src/network/connection.rs` (função `iniciar_meter_loop`, linhas `270–350`), o loop roda com `meter_poll_interval_ms = 33ms` (`config.json:16`, ~30,30 ciclos/s) e enfileira **9 pacotes de meter** por ciclo na prioridade `2` (`q2`):

- **Taxa nominal de entrada em `q2`:** $9 \times (1000 / 33) \approx \mathbf{272{,}73\text{ pacotes/s}}$
- **Taxa máxima de saída do `MidiScheduler` (`scheduler_tick_ms = 10ms` em `config.json:25`; fallback `8ms` em `config.rs:365`):** $\mathbf{100\text{ pacotes/s}}$ (ou `125 pkt/s` no fallback)
- **Acúmulo líquido:** $+172{,}73\text{ pacotes/s}$ ($\approx 621.800\text{ pacotes/hora}$)

Em `server_rust/src/midi/scheduler.rs` (linhas `69–71` e `99–105`), `enqueue(..., 2)` apenas testa se `q0` e `q1` estão vazias, **sem nenhum teto para `state.q2.len()`**. Após **5h42min (20.520s)** de uptime, `state.q2` acumulou **~3,54 milhões de `Vec<u8>`** (~85 MB de cabeçalhos `Vec` contíguos dentro de uma alocação de $2^{22} \times 24\text{ B} = 100{,}66\text{ MB}$), e `state.q2.remove(0)` (`scheduler.rs:152`) passou a executar `memmove` de dezenas de megabytes a cada pacote enviado.

> [!IMPORTANT]
> **Refinamento crucial para a correção de `q2`:**
> 1. Apenas remover a linha duplicada `connection.rs:318–320` reduz o ciclo de `9` para `8` pacotes (`8 × 30,30 = 242,42 pkt/s`), o que **ainda excede `100 pkt/s` em `+142,42 pkt/s`** (~512.700 pkt/h) e continuaria degradando o servidor após algumas horas.
> 2. Além da duplicata (`[240, 67, 48, 62, 127, 33, ...]`), as linhas `316`, `319` (`section = 127, group = 33`) e `323` (`section = 26, group = 33`) enviam **3 pacotes com seções inexistentes para meters na 01V96** (todos os 6 grupos reais de meters da 01V96 usam `section = 13 (0x0D), group = 33 (0x21)`: Master `el=4`, Inputs 1–32 `el=0 ch=0`, ST IN `el=0 p=0 ch=32`, FX Ret `el=0 p=5 ch=32`, Bus `el=1`, Aux `el=2`).
> 3. Conforme evidenciado em `log/monitor_METERS_log.txt:2–80`, o comando `F0 43 30 3E 0D 21 ...` na 01V96 atua como **renovação de subscrição de stream** (cancelada por `0D 21 7F 00 00 00 00`), e mesmo com `6` pacotes válidos é obrigatório aplicar **backpressure/coalescência** em `q2` (só enfileirar novo lote se `q2` estiver vazia) e ajustar o intervalo de renovação.

### 3.2. Acúmulo de *Missed Ticks* (`MissedTickBehavior::Burst`) no `MidiScheduler`

Em `server_rust/src/midi/scheduler.rs` (linha `138`):

```rust
let mut interval = tokio::time::interval(Duration::from_millis(tick_ms));
```

Como `tokio::time::interval` usa por padrão `MissedTickBehavior::Burst`, assim que `state.q2.remove(0)` + `output.send(&p)` superou `10ms` por iteração (~após 4h–4h30 de uptime), o `next_tick` interno ficou dezenas de milhares de ticks atrás de `Instant::now()`.

**Evidência direta no log antes mesmo do Sync (`08:11:42` e `08:11:50`):**
- `08:11:42.448Z` (envio FX slot 0) → `08:11:43.011Z` (resposta) = **563ms** (no boot saudável leva **~10ms**)
- `08:11:49.694Z` (`RECALL Cena 12`) → `08:11:50.270Z` (notificação `0x7F 0x50` de recall na mesa) = **576ms**
- `08:11:50.772Z` (envio FX slot 0) → `08:11:51.342Z` (resposta) = **570ms**

### 3.3. Mutex de `SchedulerState` preso durante `.await` (nos chunks e na drenagem) + Rajada de 5.734 req/s

Em `server_rust/src/network/sync_manager.rs`, o lock `sched.state.lock().await` é mantido preso através de pontos `.await` em **dois loops consecutivos**:

1. **Loop de enfileiramento em chunks (`linhas 757–775`):** mantém `st` preso durante `io.emit("syncStatus", ...).await` e `tokio::time::sleep(25ms).await` ao longo de 62 chunks (~1,68s).
2. **Loop de espera de drenagem (`linhas 779–804`):** mantém `st` preso durante `io.emit("syncStatus", ...).await` a cada `200ms` (`linhas 797–802`) e na emissão de `100%` (`linhas 784–789`).

> [!NOTE]
> **Por que todos os `3.184` pacotes (`88` da task auxiliar de `fire_params_only` + `3.096` de `queue_all_params_inner`) saíram a `5.734 req/s`:**  
> O bloqueio de `1,68s` nos chunks acumularia sozinho apenas ~168 ticks atrasados. A rajada integral de `3.184` pacotes sem intervalo (`0,17ms/pkt`) aconteceu porque o `interval` **já trazia dezenas de milhares de missed ticks acumulados** da última hora em que `q2.remove(0)` custava `>10ms`, mas ao migrar temporariamente o consumo para `q1.remove(0)` (`< 3.200` itens → `~0,001ms` sem tocar nos 3,54M de `q2`), o scheduler pôde descarregar todo o saldo de `Burst` direto na porta USB-MIDI.

### 3.4. Saturação na Yamaha 01V96 e o "Falso Sync"

```mermaid
sequenceDiagram
    participant ML as MeterLoop (33ms)
    participant Q as MidiScheduler (10ms Burst)
    participant SM as SyncManager
    participant MESA as Yamaha 01V96

    Note over ML,Q: Durante 5h42min: +273 pkt/s entram em q2 vs 100 pkt/s saem
    ML->>Q: q2 cresce para ~3,54M itens (remove(0) O(N) > 10ms)
    Note over Q: interval acumula dezenas de milhares de Missed Ticks (Burst)
    SM->>Q: recallScene(12) + 88 + 3.096 requests em q1 (lock preso nos chunks)
    Note over Q: q1.remove(0) leva ~0,001ms + tick() retorna em 0ns pelo saldo de Burst!
    Q->>MESA: Despeja 3.184 SysEx em ~0,55s (5.734 pkt/s, sem pacing!)
    Note over MESA: Processa só até CH4 (kInsertIn 0..3); buffer trava em requests[3095]
    MESA-->>SM: 2.753x respostas idênticas: FX Slot 3 param=0x34 val=0
    Note over SM: Vê q0+q1 == 0 -> sleep(3s) -> Emite FALSO SYNC com estado da Cena 2!
```

- Bombardeada a `0,17ms` por SysEx, a 01V96 respondeu apenas até `DEBUG kInsertIn: param_lsb=0..3` (`CH1..CH4`); os `2.753` pacotes seguintes sobrescreveram o buffer de recepção com o último pacote do lote (`requests[3095]` em `sync_manager.rs:703–705`: `build_fx_param_request(3, 52)` = `F0 43 30 3E 7F 01 58 34 03 F7`).
- Às `08:11:58.234Z`, `SyncManager` viu `q0 + q1 == 0`, aguardou `sleep(3s)` fixo e emitiu `sync` + `syncStatus: { active: false }` com quase todo o `GlobalState` ainda pertencente à **Cena 2**.

---

## 4. Problemas adicionais descobertos na auditoria v2.0

### 4.1. `SyncCounter` descartando pacotes legítimos da mesa (`CRÍTICO`)

Em `server_rust/src/midi/scheduler.rs:159–161`:

```rust
if p.len() >= 3 && p[0] == 0xF0 && p[1] == 0x43 && p[2] == 0x10 {
    sync_counter.begin_sync();
}
```

E em `server_rust/src/midi_receiver.rs:89–91`:

```rust
if sync_counter_in.should_ignore() {
    continue;
}
```

1. Esse mecanismo foi inspirado em uma hipótese antiga de `reverse_dll_project/BIBLIA_TECNICA_01V96.md` (Seção 12.4), assumindo que a mesa ecoaria cada comando `0x10` enviado. Na prática, **a Yamaha 01V96 não ecoa Parameter Changes `0x10` enviados via USB-MIDI** (fato reconhecido no próprio código em `socket_handlers.rs:224` e comprovado em `log/server_rust_log.txt:6430–6510, 9235–9500`).
2. `should_ignore()` (`midi/sync_counter.rs:18–24`) **não inspeciona tipo nem endereço do pacote recebido** (além de conter condição TOCTOU entre `load` e `fetch_sub`): sempre que `counter > 0`, **qualquer pacote vindo da mesa é descartado**.
3. Impacto direto no Sync:
   - Se o operador mover faders/EQ pouco antes ou durante um Sync (quando os meters estão parados), o saldo acumulado em `sync_counter` **descarta silenciosamente dezenas ou centenas de respostas reais do `SyncManager`**.
   - Ao final de um sync com `force_names = true`, a task `SyncNames` (`sync_manager.rs:832–843`) envia de `56` a `328` pacotes `0x10` de escrita de nomes exatamente quando o pipeline `FX SYNC` (`linhas 928–1016`) inicia suas `98` leituras (`8` Inputs + `90` Outputs) — fazendo `sync_counter` **engolir os `FxSyncAck` esperados pelo `FX SYNC`**!

### 4.2. Descarte silencioso de `recallScene` / `PhysicalSceneRecall` quando `is_syncing == true` (`CRÍTICO`)

1. Em `server_rust/src/socket_handlers.rs:718–826` (`recallScene`):
   - Linha `723`: o SysEx `0x7F 0x10` de recall da nova cena é enfileirado **imediatamente** em `q0` (trocando a cena na mesa física na hora).
   - Linhas `730` e `823`: a handler dorme `2000ms + 1200ms = 3200ms` hardcoded (ignorando `config.scene_recall_delay_ms`) **sem** marcar `is_syncing = true`, **sem** limpar `is_fully_synced` (deixando o `meter_loop` continuar despejando pacotes em `q2` por 3,2s) e **sem** emitir `syncStatus: { active: true }` para bloquear edições concorrentes nos clientes.
   - Linha `825`: chama `conn_mgr_scene.fire_params_only(false, "is_scene")`, que em `sync_manager.rs:277` executa:
     ```rust
     if self.is_syncing.swap(true, Ordering::SeqCst) {
         return;
     }
     ```
   - Se qualquer outro sync estiver rodando nesse instante (boot, `forceSync`, `syncNamesOnly`, recall anterior ou `PhysicalSceneRecall`), **`fire_params_only` aborta silenciosamente**: a mesa física já mudou para a nova cena, mas o servidor termina o sync antigo e nunca sincroniza a cena recém-carregada (**segundo vetor independente de Falso Sync**).
2. Em `server_rust/src/midi_receiver.rs:418–421` (`PhysicalSceneRecall`):
   - Sofre do mesmo descarte silencioso se `is_syncing == true` (`sync_manager.rs:70`).
   - Chama `conn_mgr_recv.trigger_sync(true, "is_scene")` (`SyncManager::fire`), que apaga `scene_manager.scenes = vec![None; 100]` e re-requisita **todas as 99 cenas da memória (~7s extras)** a cada recall feito no painel físico da mesa, além de **não disparar** a resolução/emissão `customSceneLoaded` feita pelo `recallScene` via WebSocket!

### 4.3. Colisão entre `FX SYNC` (`is_syncing_fx`) e novo Sync + bug de parser em `element = 7` (`CRÍTICO`)

1. Em `sync_manager.rs:908`, `is_syncing.store(false)` é executado **antes** da task `FX SYNC` (`linhas 928–1016`), que dorme `1500ms` e leva mais `~15–28s` enviando `98` pacotes em `q0` com a flag estática global `OUTPUT_PATCH_ACTIVE = true` (`linha 964`).
2. Se um novo sync principal iniciar enquanto `FX SYNC` está na Fase 2:
   - `protocol.rs:1109` (`element == 1`) e `1121` (`element == 2`) veem `is_output_patch_active() == true` e classificam as respostas normais de `kChannelInput/kChannelIn` e `kChannelInsertIn/kInsertIn` como `FxOutputUpdate` (descartando todos os patches físicos não-FX em `state.rs:1056`!).
   - Um segundo `FX SYNC` sobrescreve `state.fx_sync_ack_tx` (`linha 940`) e o primeiro a encerrar zera `OUTPUT_PATCH_ACTIVE = false` (`linha 1005`) no meio do segundo.
3. **Bug permanente em `protocol.rs:1172`:** para `element == 7` (`kBusInsertInput/kBusInsertIn`, requisitado em `sync_manager.rs:652`) e `element == 8`, não há ramo `if !is_output_patch_active()` — todo `kBusInsertIn` é sempre parseado como `FxOutputUpdate` mesmo fora do `FX SYNC` (comprovado em `log/server_rust_log.txt:303–330`), impedindo que patches não-FX de Insert de Bus limpem valores antigos em `state.buses[ch].insert.patch_in`.

### 4.4. Armadilha de protocolo nos 3.096 requests + lacunas de `ST IN` e `fx_params` (`ALTO`)

1. **17 requests sem resposta em `queue_all_params_inner`:**
   - `requests[0]` (`sync_manager.rs:474`): `MasterMeter::build_stop_request()` (`0D 21 7F 00 00 00 00`) apenas cessa o stream de meters e não retorna pacote de parâmetro.
   - `16` requests de Solo de AUX e BUS (`sync_manager.rs:598` com `40 + i` e `625` com `48 + i`): em `server_rust/src/midi/protocol.rs:182–238` (`build_request`), falta o bloco de remapeamento para `element = 47` (`0x2F` Output Solo) que existe em `build_change` (`protocol.rs:148–157`). Consequentemente, `build_request` envia `element = 46` (Input Solo) com `channel = 40..55` — canais inexistentes que a 01V96 ignora silenciosamente (**deixando Solos de AUX 1–8 e BUS 1–8 sem sync e quebrando qualquer contador ingênuo que espere 100% de respostas**).
2. **Corrupção ativa dos nomes de `ST IN 1–4` na mesa (`state.rs:1171` vs `name_resolver.rs:112` e `sync_manager.rs:440`):**
   - `protocol.rs:684` mapeia `element == 23` para `60, 62, 64, 66`, e `state.rs:1171` armazena em `local = 32 + (channel - 60)` → índices pares **`32, 34, 36, 38`** (deixando `33, 35, 37, 39` com `"CH 34"`, `"CH 36"`, `"CH 38"`, `"CH 40"`).
   - Já `name_resolver.rs:112` e `sync_manager.rs:440` leem `local = 32 + st_idx` → índices **`32, 33, 34, 35`**!
   - Resultado comprovado em `log/server_rust_log.txt:354–361`: todo sync com `force_names = true` detecta falsa divergência e envia `56` pacotes sobrescrevendo os nomes de `ST IN` na mesa física.
3. **Chaves `kSTIn*` inexistentes (`sync_manager.rs:480–503`):** nenhuma chave `kSTIn*` existe em `dictionary.json`; `push_req` descarta todas silenciosamente (exceto `kSetupSoloChOn` e `kChannelInput`, sendo este último duplicado com a linha `582` para `32..35`). Assim, AUX Send Levels/On, Bus Assign, Stereo Assign e Pair de `ST IN 1–4` não são sincronizados.
4. **Cache `state.fx_params` obsoleto entre cenas (`socket_handlers.rs:2448–2459` e `state.rs:1024`):** ao carregar uma nova cena em que um slot FX usa o **mesmo algoritmo** (`fx_type_id` igual) mas com parâmetros diferentes (ex.: tempo de delay ou decay de reverb), `state.fx_params[slot]` não é limpo e `requestFxSlotParams` com `force = false` devolve os parâmetros antigos da cena anterior!

### 4.5. Frontend: Falso Sync Visual no Modo Músico/Mix + inundação de `q0` (`CRÍTICO / ALTO`)

1. **Falso Sync Visual em `public/modules/socket.js:710–723` e `public_new/modules/services/socket.js:729–742`:**
   ```javascript
   if (musicianMode || technicianMixMode) {
       v = channelStates[i][`aux${activeMix}`];
       o = channelStates[i][`aux${activeMix}On`];
       if ((v === 0 || v === null || v === undefined) && (prevAuxVal > 0 || prevAuxVal === true)) {
           channelStates[i][`aux${activeMix}`] = prevAuxVal;
           v = prevAuxVal;
       }
       if ((o === false || o === null || o === undefined) && prevAuxOn === true) {
           channelStates[i][`aux${activeMix}On`] = true;
           o = true;
       }
   ```
   Quando uma nova cena zera o envio AUX (`0` = `-∞`) ou desliga o envio (`false`) de um canal que estava ativo na cena anterior, esse bloco **desfaz a atualização recebida no `sync` e restaura o valor antigo na interface** do músico/técnico!
2. **Timers do frontend injetando em `q0` sem checar sync (`fx_core.js` e `dynamics.js`):**
   - Com o modal de FX aberto, `fx_core.js:406–442` dispara `requestFxMeters` a cada `120ms` (`11` pacotes em `q0` = **`91,7 pkt/s` por aba aberta**, consumindo quase todos os `100 pkt/s` do `MidiScheduler` e travando `q1`!) + `focusFxSlot` a cada `2000ms` (pacote `0x10` que incrementa `sync_counter`).
   - Com a aba Dynamics aberta, `dynamics.js:64–70` dispara `requestDynamics` a cada `100ms` (`20 pkt/s` em `q0` por aba + reemissão redundante de `dynamicsState` do cache em `socket_handlers.rs:654`).
   - Esses requests de telemetria devem usar `q2` (não `q0`) e ser suprimidos enquanto `sync_manager.is_busy()` for `true`.

### 4.6. Boot, `midi_receiver`, Reconexão USB/Remote MIDI e I/O Bloqueante (`ALTO / MÉDIO`)

1. **Ordem de boot invertida (`main.rs:267–282`):** `boot::initialize_midi` aguarda o cooldown de `5,5s` e inicia `SyncManager::fire` antes de `midi_receiver::start_rx_loop` subir (`linha 271`), fazendo o token `FLUSH` (`0xFF 0xFE 0xFD`) descartar respostas reais dos primeiros ~21ms do sync (`log/server_rust_log.txt:98–105`).
2. **Hot path de `midi_receiver.rs`:**
   - Adquire `state_arc_in.write().await` (`linha 286`) até para `MeterData`/`GrMeter`/`FxMeterData` (onde `apply_midi` é no-op) e segura o write lock durante `.await` nas linhas `311, 472, 514, 518, 523`.
   - Possui código morto duplicado para `0x7F 0x50` (`108–139` e `250–283`) que intercepta `action == 0x04` antes de `parse_message`, impedindo `FxLibraryRecall` (`protocol.rs:532–540`), e dispara re-queries em `q0` durante `recallScene`.
   - Emite ~3.000 eventos `update` individuais durante sync (`394–401`), emite `meterDataRaw` sem throttle/guarda de sync (`308, 563–565`) e computa/emite `meterData` legado (`326–341, 554–562`) sem nenhum listener restante em `public/` ou `public_new/`.
3. **Reconexão USB-MIDI local e Remote MIDI:**
   - `midi/engine.rs:60–66` impede reconectar nas mesmas portas (`current_in_idx`/`current_out_idx` nunca voltam a `-1`), e `connection.rs:427–428` limpa imediatamente o `stop_request` recém-enfileirado.
   - `midi/remote_client.rs:152–155` e `remote_midi_server/src/main.rs:237–243` não abortam a task irmã ao sair do `tokio::select!` (mantendo `midi_out_rx.lock().await` preso na `tx_task` órfã), acumulam até 4.096 pacotes obsoletos offline, não ativam `set_nodelay(true)` nos sockets TCP (`framing.rs:14–22`) e mantêm `HEARTBEAT_MAGIC` ativo mesmo se a 01V96 desconectar do USB no host remoto.
4. **I/O síncrono e configurações:**
   - `require_setup` (`socket_handlers.rs:32` → `env_config.rs:77`) lê `.env` do disco de forma síncrona em **cada mensagem `control` de fader**; `AppConfig::load()` relê `config.json` até 5x por chamada; `write_env_map_to` (`env_config.rs:125–136`) apaga `GITHUB_TOKEN` ao salvar nome/senha.
   - `main.rs:77, 86` trunca `server_rust_log.txt` a cada boot (`File::create`) e faz escrita síncrona em arquivo nas threads do Tokio; `protocol.rs:1128` executa `println!` síncrono.
   - `fire_manual_resync` (`sync_manager.rs:266`) emite um segundo `syncStatus: { active: false }` após `queue_all_params_inner` já ter liberado `is_syncing`.

---

## 5. Arquitetura da solução definitiva (Plano de Execução Recomendado)

### Fase 1 — Blindagem do `MidiScheduler`, eliminação do `SyncCounter` e saneamento de `q2`
1. **`server_rust/src/midi/scheduler.rs`:**
   - Configurar `interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);` para garantir intervalo real mínimo de `tick_ms` (`10ms`) entre envios consecutivos após qualquer atraso.
   - Converter `q0`, `q1` e `q2` de `Vec<Vec<u8>>` para `VecDeque<Vec<u8>>` (`pop_front()` em $O(1)$).
   - Impor teto rígido e semântica de coalescência em `q2` (ex.: se `q2` já contiver pacotes ou `!q0.is_empty() || !q1.is_empty()`, descartar/substituir ciclo antigo em vez de acumular).
   - **Remover a chamada `sync_counter.begin_sync()`** (`linhas 159–161`) e remover `if sync_counter_in.should_ignore()` em `midi_receiver.rs:89–91` (aposentando o `SyncCounter` cego que engolia pacotes RX reais).
2. **`server_rust/src/network/connection.rs` e handlers de telemetria (`socket_handlers.rs`):**
   - Em `iniciar_meter_loop` (`connection.rs:281–341`): configurar `MissedTickBehavior::Delay`, pular o ciclo se `sync_manager.is_busy()` ou se `!q2.is_empty()`, e **remover os 3 pacotes inválidos/duplicados** (`linhas 316, 319, 323`), enviando em `enqueue_batch(..., 2)` apenas os **6 grupos `0D 21` válidos**.
   - Mover `requestFxMeters` (`socket_handlers.rs:2550`) e as leituras GR de `requestDynamics` (`642, 666–675`) da fila `q0` para `q2` (ignorando-os quando `sync_manager.is_busy()`), remover a reemissão repetitiva de `dynamicsState` a cada `100ms` (emitir apenas ao abrir a aba ou mudar canal) e bloquear `focusFxSlot` durante sync ativo.

### Fase 2 — Controle de época (`sync_epoch`), correção de locks e validação real de Sync
1. **Cancelamento determinístico por geração (`sync_epoch: AtomicU64` + `CancellationToken`) em `SyncManager`:**
   - Substituir o `if self.is_syncing.swap(true) { return; }` mudo por um coordenador de geração única que governe **tanto o Sync principal quanto o `FX SYNC` e o `SyncNames`**.
   - Se um novo `recallScene`, `PhysicalSceneRecall` ou `forceSync` chegar enquanto um sync/FX-sync anterior estiver ativo: cancelar o `CancellationToken` da geração anterior, resetar `OUTPUT_PATCH_ACTIVE = false`, limpar `q1` e `q2` (preservando `q0` de tempo real), enviar `MasterMeter::build_stop_request()` e iniciar de forma limpa o sync da cena mais recente.
2. **Remoção de todos os locks através de `.await`:**
   - Em `sync_manager.rs:761–775` e `781–803`, ler `st.q0.len() + st.q1.len()` em bloco `{ ... }` fechado e liberar o guard antes de `io.emit().await` e `sleep().await`.
   - Em `sync_manager.rs:151–178`, `midi_receiver.rs:286–531` e `socket_handlers.rs:2520–2537`, extrair snapshots/eventos e soltar `GlobalState` antes de qualquer `.await`; criar fast-path em `midi_receiver.rs` para `MeterData`/`GrMeter`/`FxMeterData` sem adquirir `state.write().await`.
3. **Saneamento dos requests e validação adaptativa de completude (anti-Falso-Sync sem risco de deadlock):**
   - Corrigir `midi::protocol::build_request` (`protocol.rs:182–238`) para mapear `kSetupSoloChOn/kSoloChOn` (`40..=47` e `48..=55`) para `element = 47` (igual a `build_change`).
   - Corrigir `protocol.rs:1172` para respeitar `is_output_patch_active()` em `element == 7` (`kBusInsertIn`) e `element == 8`.
   - Remover o loop morto `kSTIn*` (`sync_manager.rs:480–503`) completando `ST IN` em `32..40`, remover a duplicata de `kChannelInput` (`32..35`), corrigir o índice local de nomes de `ST IN` (`32 + st_idx * 2` consistente entre `state.rs`, `name_resolver.rs` e `sync_manager.rs`), limpar `state.fx_params` no início de sync de cena e unificar `fire_params_only` em uma única task sem os `64` `stop_request` redundantes.
   - Rastrear endereços únicos respondidos durante a época de sync (`HashSet<[u8; 5]>` alimentado pelo `midi_receiver`, ignorando repetições patológicas de um mesmo endereço como as 2.753× de `Slot 3 param 0x34`): após `q1` zerar, aguardar janela adaptativa de quiescência RX (ex.: `250ms` sem novas respostas após receber ≥98% dos endereços esperados); caso faltem endereços (perda em trânsito), reenviar **apenas os endereços faltantes** (até 2 tentativas com pacing seguro) antes de emitir `sync` e `syncStatus: { active: false }`. Remover o `emit("syncStatus", false)` duplicado em `fire_manual_resync`.

### Fase 3 — Unificação de `recallScene` (Web + Físico) e correções no Frontend
1. **Fluxo unificado de Recall (`socket_handlers.rs:712–828` + `midi_receiver.rs:418–421`):**
   - Tanto no `recallScene` via WebSocket quanto no `PhysicalSceneRecall` vindo da mesa: marcar imediatamente estado de sync/recall ativo, emitir `syncStatus: { active: true, type: "is_scene" }` para **todos** os clientes (eliminando a janela cega de `3,2s`), limpar `q1`/`q2`, enviar `stop_request` + SysEx de recall (quando originado na web), usar `config.scene_recall_delay_ms` para aguardar o DSP/faders motorizados da 01V96 estabilizarem, resolver a Custom Scene (`REGIS`, etc.) e disparar `fire_params_only(true, "is_scene")` (garantindo leitura dos nomes físicos da cena carregada e aplicação controlada dos nomes curtos da Custom Scene nos visores da 01V96 sem re-ler as 99 cenas no recall físico).
2. **Frontend (`public/modules/socket.js` e `public_new/modules/services/socket.js`):**
   - **Remover a sobrescrita indevida de `prevAuxVal` / `prevAuxOn`** (`public/modules/socket.js:713–720` e `public_new/modules/services/socket.js:732–739`) para que envios AUX em `0` (`-∞`) ou `OFF` (`false`) na cena carregada reflitam fielmente o estado real da mesa no Modo Músico e Técnico Mix.
   - Corrigir `globalId` dos `ST IN` no loop de `sync` (`60 + (i - 32)` em vez de `60 + (i - 32) * 2`) e adicionar fallback de segurança no `blockingOverlay` em desconexões.

### Fase 4 — Robustez de Boot, Reconexão USB/Remote MIDI e I/O Assíncrono
1. **Boot (`main.rs:266–283`):** iniciar `midi_receiver::start_rx_loop` **antes** de `boot::initialize_midi` e garantir que o `FLUSH` de RX conclua antes de disparar `SyncManager::fire`.
2. **Reconexão Local e Remote MIDI (`engine.rs`, `connection.rs`, `remote_client.rs`, `remote_midi_server`, `framing.rs`):**
   - Resetar `current_in_idx = -1` / `current_out_idx = -1` e fechar conexões `midir` em `handle_disconnection`; limpar filas **antes** de enfileirar o `stop_request` de desconexão; não abortar o próprio monitor remoto.
   - Adicionar `.abort()` explícito nas tasks perdedoras dos `tokio::select!`, drenar `midi_out_rx` ao desconectar, ativar `stream.set_nodelay(true)` e propagar perda de USB-MIDI do `remote_midi_server` para o cliente.
3. **Higiene de I/O e Logs (`main.rs`, `midi_receiver.rs`, `env_config.rs`, `monitoring.rs`):**
   - Trocar `File::create` síncrono por `tracing_appender::non_blocking` em modo append/rotação; suprimir emissões individuais de `update` durante sync ativo; aplicar throttle/guarda de sync em `meterDataRaw` e remover o cálculo morto de `meterData`; cachear `EnvStatus`/`AppConfig` em memória (eliminando leitura de `.env` a cada movimento de fader) preservando chaves extras como `GITHUB_TOKEN`; usar token por instância em `MonitoringManager::start_standalone`.
