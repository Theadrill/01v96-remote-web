# Relatório técnico: investigação de falso sync ao carregar cena (`REGIS` / Cena 12)

**Data:** 29/11/2026  
**Escopo:** `server_rust` (`midi/scheduler.rs`, `network/connection.rs`, `network/sync_manager.rs`, `socket_handlers.rs`)  
**Status:** Investigação concluída (aguardando execução do plano de correção)

---

## 1. Resumo executivo

Ao carregar a cena física 12 (associada à Custom Scene `REGIS`) após ~5h42min de uptime do servidor (`02:28:58Z` → `08:11:49Z`), o `SyncManager` despejou **3.096 requisições SysEx em menos de 0,6 segundo (~5.734 req/s)** em vez dos ~31 segundos esperados (`10ms` por pacote). A Yamaha 01V96 processou apenas os primeiros canais (até `CH4`), teve seu buffer de recepção saturado/sobrescrito pelo último pacote do lote (`FX Slot 3, param 0x34`) — respondendo **2.753 vezes seguidas** a esse único parâmetro — e o servidor declarou sincronização concluída (`syncStatus: { active: false }`) com ~90% do `GlobalState` preso nos parâmetros antigos da Cena 2.

| # | Severidade | Arquivo / Módulo | Causa identificada |
|---|---|---|---|
| **1** | **Crítica** | `server_rust/src/network/connection.rs` + `midi/scheduler.rs` | Fila `q2` (meters) cresce sem limite (+172,7 pkt/s líquidos → ~3,5 milhões de itens após 5h42min) e usa `Vec::remove(0)` ($O(N)$), degradando o tick acima de `10ms` |
| **2** | **Crítica** | `server_rust/src/midi/scheduler.rs` | `tokio::time::interval(10ms)` usa o modo padrão `MissedTickBehavior::Burst`, acumulando milhares de ticks atrasados e disparando `q1` em rajada com `0ms` de intervalo |
| **3** | **Alta** | `server_rust/src/network/sync_manager.rs` | `sched.state.lock().await` é mantido preso durante `io.emit().await` e `sleep(25ms).await` nos 62 chunks (~1,68s), bloqueando o scheduler e agravando o burst |
| **4** | **Alta** | `server_rust/src/network/sync_manager.rs` | Critério de término verifica apenas `q0.len() + q1.len() == 0` + `sleep(3s)`, sem validar respostas recebidas da mesa (gerando o falso sync) |
| **5** | **Média** | `server_rust/src/socket_handlers.rs` + `sync_manager.rs` | `q2` não é limpa no `recallScene` / `fire_*`; `fire_params_only` cria duas tasks concorrentes com 64 `stop_request` duplicados; `force_names = false` pula leitura/aplicação de nomes físicos no recall |

---

## 2. Log registrado no incidente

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
2026-11-29T08:11:56.045159Z  INFO server_rust::midi_receiver: 🎵 [FX PARAM] Slot 3 param=0x34 (52) val=0
2026-11-29T08:11:56.045514Z  INFO server_rust::midi_receiver: 🎵 [FX PARAM] Slot 3 param=0x34 (52) val=0
2026-11-29T08:11:56.048448Z  INFO server_rust::midi_receiver: 🎵 [FX PARAM] Slot 3 param=0x34 (52) val=0
2026-11-29T08:11:56.048960Z  INFO server_rust::midi_receiver: 🎵 [FX PARAM] Slot 3 param=0x34 (52) val=0
2026-11-29T08:11:56.049305Z  INFO server_rust::midi_receiver: 🎵 [FX PARAM] Slot 3 param=0x34 (52) val=0
2026-11-29T08:11:56.053244Z  INFO server_rust::midi_receiver: 🎵 [FX PARAM] Slot 3 param=0x34 (52) val=0
2026-11-29T08:11:56.055623Z  INFO server_rust::midi_receiver: 🎵 [FX PARAM] Slot 3 param=0x34 (52) val=0
2026-11-29T08:11:56.059320Z  INFO server_rust::midi_receiver: 🎵 [FX PARAM] Slot 3 param=0x34 (52) val=0
2026-11-29T08:11:56.060285Z  INFO server_rust::midi_receiver: 🎵 [FX PARAM] Slot 3 param=0x34 (52) val=0
2026-11-29T08:11:56.062725Z  INFO server_rust::midi_receiver: 🎵 [FX PARAM] Slot 3 param=0x34 (52) val=0
2026-11-29T08:11:56.063726Z  INFO server_rust::midi_receiver: 🎵 [FX PARAM] Slot 3 param=0x34 (52) val=0
```

### 2.2. Continuação extraída de `log/server_rust_log.txt` (linhas 6492–9246)

No arquivo completo `log/server_rust_log.txt`, a mensagem `🎵 [FX PARAM] Slot 3 param=0x34 (52) val=0` repetiu-se **2.753 vezes consecutivas** entre `08:11:56.044Z` (linha 6492) e `08:11:59.584Z` (linha 9244), enquanto o `SyncManager` declarou a sincronização concluída no meio dessa enxurrada às `08:11:58.234Z` (linha 8194):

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

Compare com o sync saudável do **boot** na mesma sessão (`02:29:12Z` → `02:29:49Z`, linhas 70–326), em que a fila drenou exatamente **20 requests a cada 200ms** (`10ms` por request, levando ~34 segundos):

```text
70:  2026-11-29T02:29:12.164068Z  INFO server_rust::network::sync_manager: 📦 [Sync] 3376 requests preparados. Enfileirando em lote...
131: 2026-11-29T02:29:14.202950Z  INFO server_rust::network::sync_manager: ⏳ [Sync] Aguardando 3169 requests na fila...
132: 2026-11-29T02:29:14.404489Z  INFO server_rust::network::sync_manager: ⏳ [Sync] Aguardando 3149 requests na fila...
133: 2026-11-29T02:29:14.605642Z  INFO server_rust::network::sync_manager: ⏳ [Sync] Aguardando 3129 requests na fila...
...
308: 2026-11-29T02:29:45.823826Z  INFO server_rust::network::sync_manager: ⏳ [Sync] Aguardando 7 requests na fila...
326: 2026-11-29T02:29:49.059588Z  INFO server_rust::network::sync_manager: ✅ [SyncManager] Sincronizacao concluida!
```

---

## 3. Análise detalhada da causa raiz

### 3.1. Crescimento infinito de `q2` (Meters) + `Vec::remove(0)` $O(N)$

Em `server_rust/src/network/connection.rs` (linhas 278–341), `iniciar_meter_loop` roda com `meter_poll_interval_ms = 33ms` (~30,3 ciclos/s) e enfileira **9 pacotes de meter** por ciclo na prioridade `2` (`q2`) — incluindo uma linha duplicada nas linhas 316 e 319 (`[240, 67, 48, 62, 127, 33, 0, 0, 0, 0, 32, 247]`):

- **Taxa de entrada em `q2`:** $9 \times 30{,}3 \approx \mathbf{272{,}7\text{ pacotes/s}}$
- **Taxa máxima de saída do `MidiScheduler` (`scheduler_tick_ms = 10ms`):** $\mathbf{100\text{ pacotes/s}}$
- **Acúmulo líquido:** $+172{,}7\text{ pacotes/s}$ ($\approx 621.700\text{ pacotes/hora}$)

Em `server_rust/src/midi/scheduler.rs` (linhas 99–105), `enqueue(..., 2)` apenas testa se `q0` e `q1` estão vazias, **sem nenhum teto máximo para `state.q2.len()`**. Após **5h42min (20.520s)** de uptime entre `02:28:58Z` e `08:11:49Z`, `state.q2` acumulou **~3,5 milhões de `Vec<u8>`** (~84 MB apenas no buffer contíguo de cabeçalhos `Vec`).

Além disso, `scheduler.rs` (linhas 6–8 e 148–152) armazena as filas em `Vec<Vec<u8>>` e retira elementos com `remove(0)` — uma operação **$O(N)$** que desloca dezenas de megabytes na RAM a cada pacote enviado.

### 3.2. Acúmulo de *Missed Ticks* (`MissedTickBehavior::Burst`) no `MidiScheduler`

Em `server_rust/src/midi/scheduler.rs` (linha 138):

```rust
let mut interval = tokio::time::interval(Duration::from_millis(tick_ms));
```

No Tokio, `tokio::time::interval` utiliza por padrão **`MissedTickBehavior::Burst`**. Assim que `state.q2.remove(0)` + `output.send(&p)` passou a custar mais de `10ms` por iteração, o `next_tick` interno do `interval` ficou progressivamente para trás do `Instant::now()`, acumulando **milhares de ticks atrasados**.

**Evidência direta no log antes mesmo do Sync (`08:11:42` e `08:11:50`):**  
Como o `interval` já estava disparando continuamente sem pausa em `q2`, o buffer USB-MIDI do driver/01V96 permanecia constantemente entupido com ~565ms de requisições antigas de meter:

- `08:11:42.448Z` (envio FX slot 0) → `08:11:43.011Z` (resposta) = **563ms** (no boot às `02:29:44Z` levava **10ms**)
- `08:11:49.694Z` (`RECALL Cena 12`) → `08:11:50.270Z` (notificação FX da mesa) = **576ms**
- `08:11:50.772Z` (envio FX slot 0) → `08:11:51.342Z` (resposta) = **570ms**

### 3.3. Mutex preso durante `.await` nos chunks + Explosão de 5.734 req/s em `q1`

Em `server_rust/src/network/sync_manager.rs` (linhas 757–775):

```rust
for chunk in requests.chunks(chunk_size) {
    sched.enqueue_batch(chunk.to_vec(), 1).await;
    sent += chunk.len();
    
    let st = sched.state.lock().await; // <-- LOCK ADQUIRIDO AQUI
    let remaining_in_queue = st.q0.len() + st.q1.len();
    ...
    let _ = io.emit("syncStatus", ...).await; // <-- AWAIT COM MUTEX PRESO
    tokio::time::sleep(std::time::Duration::from_millis(chunk_delay_ms)).await; // <-- SLEEP DE 25ms COM MUTEX PRESO
} // <-- st SÓ É LIBERADO NO FIM DA ITERAÇÃO
```

1. O guard `st` segura o Mutex de `SchedulerState` durante `io.emit().await` e `sleep(25ms).await` ao longo dos **62 chunks (~1,68s)**.
2. Assim que o loop de chunks terminou (`~08:11:54.60Z`) e soltou o Mutex, o `MidiScheduler` passou a consumir `state.q1.remove(0)` (vetor pequeno de `< 2.000` itens → `0,001ms`, sem tocar nos 3,5 milhões de `state.q2`) enquanto `interval.tick().await` retornava em **0ns** para compensar os milhares de ticks atrasados (`Burst`):
   - `08:11:54.796Z`: `1975` requests restantes
   - `08:11:54.998Z` (+201,5ms): `819` requests restantes → **1.156 requests enviados em 201,5ms = 5.734 requests/s (1 pacote a cada 0,17ms, zero intervalo!)**
   - `08:11:55.14Z`: fila `q1` chega a **0**.

### 3.4. Saturação na Yamaha 01V96 e o "Falso Sync"

```mermaid
sequenceDiagram
    participant ML as MeterLoop (33ms)
    participant Q as MidiScheduler (10ms Burst)
    participant SM as SyncManager
    participant MESA as Yamaha 01V96

    Note over ML,Q: Durante 5h42min: +273 pkt/s entram em q2 vs 100 pkt/s saem
    ML->>Q: q2 cresce para ~3,5M itens (remove(0) O(N) > 10ms)
    Note over Q: interval acumula milhares de Missed Ticks (Burst)
    SM->>Q: recallScene(12) + 3.096 requests em q1 (segurando Mutex por 1,68s)
    Note over Q: Chunks terminam -> q1.remove(0) leva 0,001ms + tick() retorna em 0ns!
    Q->>MESA: Despeja ~3.096 SysEx em ~0,5s (5.734 pkt/s, sem pacing!)
    Note over MESA: Processa só até CH4 (kInsertIn 0..3); buffer trava no último pacote (#3095)
    MESA-->>SM: 2.753x respostas idênticas: FX Slot 3 param=0x34 val=0
    Note over SM: Vê q0+q1 == 0 -> sleep(3s) -> Emite FALSO SYNC com estado da Cena 2!
```

- Bombardeada a `0,17ms` por SysEx, a 01V96 só respondeu aos primeiros pacotes (até `DEBUG kInsertIn: param_lsb=0..3`, canais 1 a 4 — das 32 entradas, `param_lsb=4..31` nunca chegaram).
- Os **2.753 pacotes seguintes** sobrescreveram o buffer com o **último request do lote** quando `force_names == false` (`requests[3095]` em `sync_manager.rs`, linhas 703–705: `build_fx_param_request(3, 52)` → `F0 43 30 3E 7F 01 58 34 03 F7`), gerando **2.753 respostas idênticas** `Slot 3 param=0x34 (52) val=0`.
- Como `sync_manager.rs` (linhas 782–910) apenas espera `st.q0.len() + st.q1.len() == 0` seguido de um `sleep(3s)` fixo — sem verificar se as respostas realmente retornaram —, às `08:11:58.234Z` ele emitiu `sync` e `syncStatus: { active: false }` com o estado quase inteiro ainda pertencente à **Cena 2**.

---

## 4. Problemas secundários identificados no `recallScene`

1. **`q2` não é limpa no `recallScene` nem no início de `fire_*`** (`socket_handlers.rs` linhas 718–724; `sync_manager.rs` linhas 271–320): meters acumulados atrasam o envio do SysEx de recall e competem no barramento MIDI.
2. **Tasks concorrentes e 64 `stop_request` redundantes em `fire_params_only`** (`sync_manager.rs` linhas 287–320): `fire_params_only` dispara um `tokio::spawn` que enfileira 64 `MasterMeter::build_stop_request()` + faders parciais ao mesmo tempo em que `self.queue_all_params` dispara outro `tokio::spawn` inserindo os 3.096 requests em `q1`.
3. **Divergência em `force_names` ao carregar Custom Scene (`REGIS`)** (`socket_handlers.rs` linhas 818–825):
   - O comentário da linha 818 afirma que os nomes da Custom Scene serão enviados à mesa pelo `sync_manager` após o término do sync físico.
   - Contudo, a linha 825 invoca `conn_mgr_scene.fire_params_only(false, "is_scene")` (`force_names = false`), pulando tanto a leitura dos nomes físicos da Cena 12 quanto o bloco `if force_names` (`sync_manager.rs` linhas 810–844) que grava os nomes curtos da cena `REGIS` nos visores físicos da 01V96.

---

## 5. Plano de correção recomendado

### Fase 1 — Blindagem do `MidiScheduler` e controle de backpressure em `q2`
1. Em `server_rust/src/midi/scheduler.rs`, configurar `interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);` para garantir intervalo real mínimo de `tick_ms` (`10ms`) entre envios consecutivos em qualquer cenário de carga ou longo uptime.
2. Trocar `q0`, `q1` e `q2` de `Vec<Vec<u8>>` para `VecDeque<Vec<u8>>`, substituindo `remove(0)` ($O(N)$) por `pop_front()` ($O(1)$).
3. Limitar `q2` (ex.: descartar ou pular novo ciclo de meter em `iniciar_meter_loop` caso `q2` não esteja vazia, ou limitar `q2` a 16 pacotes com descarte dos mais antigos) e remover o request duplicado em `connection.rs` (linhas 318–320).

### Fase 2 — Correção do lock, unificação de `fire_params_only` e validação real de Sync
1. Em `server_rust/src/network/sync_manager.rs` (linhas 761–775), ler `st.q0.len() + st.q1.len()` em escopo fechado e **dropar o lock `st` imediatamente antes** de `io.emit().await` e `tokio::time::sleep().await`.
2. Limpar `q2` (`sched.clear(Some(2)).await`) no início de `fire`, `fire_manual_resync`, `fire_params_only` e `sync_names_only`, e unificar `fire_params_only` em uma única task sequencial sem os 64 `stop_request` repetidos.
3. Rastrear respostas efetivamente recebidas durante o sync (ignorando repetições patológicas de um mesmo endereço/parâmetro) para detectar perda em trânsito, aguardar drenagem adaptativa das respostas e executar retry controlado antes de emitir `syncStatus: { active: false }`.

### Fase 3 — Ajustes em `recallScene`
1. Em `server_rust/src/socket_handlers.rs` (antes da linha 723), executar `scheduler_scene.clear(Some(2)).await` antes de enfileirar o SysEx de recall da cena.
2. Definir se `recallScene` (linha 825) deve passar `force_names = true` (`conn_mgr_scene.fire_params_only(true, "is_scene")`) para ler os nomes físicos da cena carregada e gravar os nomes da Custom Scene (`REGIS`) nos visores físicos da 01V96.
