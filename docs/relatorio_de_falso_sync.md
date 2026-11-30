# Relatório técnico: investigação, validação crítica e plano cirúrgico de falso sync (`REGIS` / Cena 12)

**Data original:** 29/11/2026  
**Auditoria expandida (v2.0):** 29/11/2026  
**Revisão crítica de veracidade e contenção de risco (v3.0):** 30/11/2026  
**Escopo:** `server_rust` (foco cirúrgico no motor de Sync MIDI) e avaliação crítica dos pontos levantados em `public`, `public_new` e `remote_midi_server`  
**Status:** Todos os 17 pontos auditados contra o código-fonte, logs reais e histórico Git — plano enxuto de baixo risco definido (aguardando autorização)

---

## 1. Resumo executivo e conclusão da revisão v3.0

Ao carregar a cena física 12 (Custom Scene `REGIS`) após ~5h42min de uptime (`02:28:58Z` → `08:11:49Z`), o `MidiScheduler` despejou **3.184 requisições SysEx em ~0,55s (~5.734 req/s, 0,17ms/pacote)** em vez dos ~32 segundos normais (`10ms`/pacote). A Yamaha 01V96 processou apenas até `CH4` (`kInsertIn 0..3`), teve seu buffer saturado pelo último pacote do lote (`FX Slot 3, param 0x34`) — respondendo **2.753 vezes seguidas** a esse único parâmetro — e o `SyncManager` declarou o sync concluído com ~90% do `GlobalState` preso nos valores da Cena 2.

Na passagem anterior (v2.0), a varredura irrestrita do repositório misturou causas reais do Falso Sync com problemas de outros subsistemas, micro-otimizações e **propostas arquiteturais de alto risco** (que chegariam a reverter regras pedidas pelo usuário ou introduzir novos bugs no Sync).

### Conclusão da validação ponto a ponto (v3.0)

1. **As 5 causas originais + 3 achados da v2.0 (`N1`, `N2`, `N5`) são 100% verdadeiros e relevantes para a estabilidade do Sync**, e podem ser resolvidos com **mudanças cirúrgicas mínimas (~40 linhas em 4 arquivos)** sem alterar o protocolo nem reescrever o `SyncManager`.
2. **Quatro sugestões de "correção" da v2.0 eram PERIGOSAS para o Sync e foram bloqueadas nesta revisão:**
   - **Reverter regra explícita do usuário (`N9`):** suprimir `update` durante sync em `midi_receiver.rs:394` violaria diretamente o comentário da linha `389` (`// REGRA DESATIVADA A PEDIDO DO USUÁRIO`).
   - **Máquina de retry por endereço `HashSet<[u8; 5]>`:** alto risco de falsos negativos e travamento do sync (respostas da 01V96 nem sempre espelham 1:1 os 5 bytes do request, além dos 17 requests atuais que não geram resposta). Com o pacing de `10ms` restaurado, a 01V96 já responde de forma determinística (comprovado nos logs de boot).
   - **Abortar sync em andamento no meio com `CancellationToken` (`sync_epoch`):** a 01V96 não possui cancelamento de SysEx já enviados no cabo USB; abortar no meio mistura respostas em voo da cena anterior com a nova. Enfileirar um *resync pendente* após o término é muito mais simples e seguro.
   - **Remover `prevAuxVal` no frontend (`N4`) antes de estabilizar o backend:** o histórico Git (`commit 2dec4b0`) mostra que esse código foi criado propositalmente como proteção contra syncs incompletos zerando mix de músicos no iOS.
3. **Outros pontos da v2.0 (`N6`, `N7`, `N8`, `N10`, `N11`, `N12`) são factualmente verdadeiros no código, mas NÃO causaram o Falso Sync** (são bugs isolados de nomes de `ST IN`, modo `remote_midi` ou higiene geral de I/O) e **não devem ser misturados** na intervenção delicada do Sync.

---

## 2. Log registrado no incidente original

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

### 2.2. Continuação extraída da sessão do incidente (linhas 6490–9245)

```text
6490: 2026-11-29T08:11:54.796809Z  INFO server_rust::network::sync_manager: ⏳ [Sync] Aguardando 1975 requests na fila...
6491: 2026-11-29T08:11:54.998385Z  INFO server_rust::network::sync_manager: ⏳ [Sync] Aguardando 819 requests na fila...
6492: 2026-11-29T08:11:56.044792Z  INFO server_rust::midi_receiver: 🎵 [FX PARAM] Slot 3 param=0x34 (52) val=0
... [2.753 linhas idênticas de Slot 3 param=0x34 (52) val=0] ...
8175: 2026-11-29T08:11:58.222603Z  INFO server_rust::network::sync_manager: 🔍 [SYNC-FINAL] CH1: fader=0, on=false, solo=false, pan=0, att=-387, eq.on=true, paired=false, paired_with=None, pair_source=None
8194: 2026-11-29T08:11:58.234089Z  INFO server_rust::network::sync_manager: ✅ [SyncManager] Sincronizacao concluida!
... [mais ~1.050 linhas de Slot 3 param=0x34 (52) val=0 até 08:11:59.584Z] ...
```

---

## 3. Verificação ponto a ponto de tudo que foi levantado (Matriz de Veracidade e Risco)

### 3.1. Causas originais (1 a 5) e seus refinamentos

| Item | É verdade no código? | Causa Falso Sync? | Avaliação crítica e risco de mexer |
|---|---|---|---|
| **C1 — Crescimento infinito de `q2` + `Vec::remove(0)` $O(N)$** (`connection.rs:312` + `scheduler.rs:99, 152`) | **Sim (100%)** | **Sim (gatilho primário após horas ligado)** | `272,7 pkt/s` entram vs `100 pkt/s` saem → ~3,54M itens em 5h42min. O refinamento de que só tirar a linha duplicada (`319`) ainda deixa `+142 pkt/s` é **verdadeiro**: é obrigatório limitar `q2` (`if state.q2.is_empty()`) e usar `VecDeque`. **Atenção:** remover a duplicata óbvia (`319`) é seguro, mas **não** convém remover os pacotes `127, 33` (`316`) e `26, 33` (`323`) que vêm desde o Node.js para evitar *wake-up delay* de meters na 01V96. |
| **C2 — `tokio::time::interval` em `MissedTickBehavior::Burst`** (`scheduler.rs:138`) | **Sim (100%)** | **Sim (causa direta da rajada de 5.734 req/s)** | Quando `q2.remove(0)` ultrapassou `10ms`, o `interval` acumulou milhares de ticks atrasados e descarregou `q1` inteiro com `0ms` de intervalo. Configurar `MissedTickBehavior::Delay` (1 linha) tem **risco zero** e impede qualquer rajada futura. |
| **C3 — Lock `sched.state` preso durante `.await`** (`sync_manager.rs:761–775` e `781–803`) | **Sim (100%)** | **Contribui (bloqueia scheduler por 1,68s)** | Soltar o guard imediatamente após ler `q0.len() + q1.len()` (antes de `io.emit().await` e `sleep().await`) tem **risco zero**. |
| **C4 — Fim do sync olha só `q0 + q1 == 0` + `sleep(3s)`** (`sync_manager.rs:782–910`) | **Sim (100%)** | **Sim (mas é consequência de C1+C2)** | O alerta da v2.0 sobre os **17 requests sem resposta** (`1` `stop_request` + `16` `kSetupSoloChOn` de AUX/BUS) é **verdadeiro** — e prova justamente por que **NÃO se deve criar uma máquina complexa de `HashSet<[u8; 5]>` + retry automático**: o protocolo da 01V96 tem exceções de endereço entre TX e RX, e qualquer divergência travaria o sync. Com o pacing de `10ms` garantido por `C1+C2`, o sync já funciona de forma determinística; basta logar `WARN` diagnóstico se o total de respostas válidas for anormalmente baixo. |
| **C5 — `q2` suja no recall, 2 tasks com 64 `stop_request` em `fire_params_only` e `force_names = false`** | **Sim (100%)** | **Parcial (atrasa recall em ~570ms e omite nomes)** | Limpar `q2` antes do sync/recall e juntar as 2 tasks de `fire_params_only` é simples e seguro. Já mudar `force_names` para `true` no `recallScene` (`socket_handlers.rs:825`) adiciona `280` requests (+2,8s) e grava nomes nos visores da mesa — deve ser opção deliberada, separada da correção do bug. |

---

### 3.2. Auditoria dos 12 pontos novos da v2.0 (`N1` a `N12`)

| Item | É verdade? | Causa Falso Sync? | Veredicto técnico (Entra agora / Separado / NÃO FAZER) |
|---|---|---|---|
| **N1 — `SyncCounter` engole pacotes RX reais** (`scheduler.rs:159` + `midi_receiver.rs:89`) | **Sim (100%)** | **Sim (descarta respostas reais)** | **ENTRA AGORA (excelente achado).** Todo envio `F0 43 10` (fader, EQ, `recallScene`, `focusFxSlot`, e os 96 pacotes de `SyncNames` comprovados em `server_rust_log.txt:325`) soma `+1` no contador, mas a 01V96 não ecoa `0x10` via USB-MIDI; `should_ignore()` descarta cegamente os próximos pacotes reais vindos da mesa. Desativar `sync_counter.begin_sync()` é seguro (em conexão direta USB `Yamaha 01V96-1` não há loopback). |
| **N2 — `recallScene` / `PhysicalSceneRecall` durante `is_syncing == true` dá `return` mudo** (`socket_handlers.rs:825`, `sync_manager.rs:70, 277`) | **Sim (100%)** | **Sim (se trocar de cena durante sync)** | **ENTRA VERSÃO SIMPLES.** O problema é real (a mesa muda de cena, mas o `fire_params_only` aborta se já houver sync rodando). **NÃO FAZER** `CancellationToken` abortando sync pela metade (respostas em voo da cena velha contaminariam a nova). **Fazer apenas:** flag `pending_resync: AtomicBool` que dispara 1 novo `fire_params_only` assim que o sync atual concluir. |
| **N3 — Overlap de `FX SYNC` (`OUTPUT_PATCH_ACTIVE`) com novo Sync + `element == 7`** (`sync_manager.rs:908`, `protocol.rs:1172`) | **Parcial** | **Só se iniciar novo sync durante Fase 2 de FX** | **ENTRA GUARDA SIMPLES / NÃO MEXER EM `protocol.rs:1172`.** Fazer `is_syncing` (ou guarda de `pending_resync`) aguardar `is_syncing_fx` evita colisão com `OUTPUT_PATCH_ACTIVE`. Já `element == 7` em `protocol.rs:1172` afeta apenas patches não-FX de Insert de Bus e faz parte da arquitetura SSOT de FX Outputs — **não mexer agora**. |
| **N4 — `prevAuxVal` / `prevAuxOn` em `socket.js` restaurando AUX antigo quando vem `0`/`false`** (`socket.js:713–720`) | **Sim (100%)** | **Sim (visual no Modo Músico/Mix)** | **NÃO MEXER ANTES DO BACKEND.** O `git log` (`commit 2dec4b0`) revelou que esse bloco foi criado propositalmente pelo autor para impedir que syncs falhos zerassem canais aleatoriamente no iOS no modo músico. Só deve ser revisado em etapa futura, após validar em produção que o backend nunca mais envia sync truncado. |
| **N5 — `requestFxMeters` (`91,7 pkt/s`) e `requestDynamics` (`20 pkt/s`) na fila `q0`** (`fx_core.js:412`, `socket_handlers.rs:2550`) | **Sim (quando modal aberto)** | **Estrangula `q1` se modal FX estiver aberto** | **ENTRA GUARDA DE 3 LINHAS.** Não rodou no incidente `REGIS` (clientes estavam em `ins`), mas se alguém abrir o modal de FX durante um sync, `q0` consome 91% da banda do scheduler. Basta adicionar `if sync_manager.is_busy() { return; }` em `requestFxMeters`, `focusFxSlot` e nos envios MIDI de `requestDynamics` no `socket_handlers.rs` (sem mexer no JS). |
| **N6 — Índice local errado de nomes `ST IN 1–4` (`32,34,36,38` vs `32,33,34,35`)** (`state.rs:1171` vs `name_resolver.rs:112`) | **Sim (100%)** | **Não (afeta nomes de `ST IN`)** | **SEPARADO (commit isolado futuro).** Comprovado em `server_rust_log.txt:318–325` (envia ~56–96 pacotes `0x10` corrigindo `CH34/CH36` no boot). Com `N1` corrigido, deixa de afetar o `FX SYNC`; pode ser corrigido depois em PR isolado de nomes. |
| **N7 — Chaves `kSTIn*` ausentes no `dictionary.json` + `state.fx_params` não limpo** (`sync_manager.rs:480`, `socket_handlers.rs:2448`) | **Sim (100%)** | **`fx_params` mostra FX antigo se ID igual** | **SÓ `fx_params.clear()` AGORA; `kSTIn*` SEPARADO.** Limpar `state.fx_params.clear()` no recall/sync é 1 linha segura. Já mapear novas chaves SysEx de `ST IN` exige teste em bancada e aumenta o tamanho do sync — fora de escopo agora. |
| **N8 — Ordem de boot `initialize_midi` antes de `start_rx_loop`** (`main.rs:267–271`) | **Sim (100%)** | **Risco mínimo nos primeiros ~1ms do boot** | **OPCIONAL / BAIXO RISCO.** No log (`02:35:14.205Z`), o `FLUSH` roda `0,5ms` após `fire` (antes da 01V96 responder ao `edit_buffer`), descartando apenas meters órfãos. Mover `start_rx_loop` para cima de `boot::initialize_midi` é limpo, mas não tem relação com recall de cenas. |
| **N9 — Lock em `midi_receiver.rs`, `0x7F 0x50` duplicado, suprimir `update` no sync e remover `meterData`** | **Misto (contém armadilha)** | **Não** | **NÃO FAZER.** A linha `389` de `midi_receiver.rs` diz explicitamente `// REGRA DESATIVADA A PEDIDO DO USUÁRIO` sobre não suprimir `update` durante o sync! Refatorar locks do `midi_receiver` mexe no caminho crítico de todo o áudio/controle sem necessidade. |
| **N10 — `engine.rs:60` `"Already connected"` e `handle_disconnection`** | **Sim no código** | **Não** | **FORA DE ESCOPO.** No USB local, o Watchdog (`connection.rs:302`) reinicia o executável inteiro quando a mesa para de responder, reabrindo portas limpas. |
| **N11 — `RemoteClient` não aborta `tx_task` no `tokio::select!` + `TCP_NODELAY`** (`remote_client.rs:152`) | **Sim (100%)** | **Não no USB local (`remote_midi: false`)** | **SEPARADO (backlog de Remote MIDI).** Bug real de reconexão TCP quando `remote_midi = true`, mas 100% desconectado do motor de Sync local. |
| **N12 — `.env` síncrono em `require_setup`, `GITHUB_TOKEN`, `File::create` do log, `cpal`** | **Sim no código** | **Não (zero relação)** | **FORA DE ESCOPO.** Higiene geral de I/O, configuração e monitoramento de áudio; zero impacto no Sync MIDI. |

---

## 4. Fluxo real do incidente confirmado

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

---

## 5. Plano cirúrgico recomendado (Mínimo Risco, Máxima Efetividade)

Para proteger a parte mais sensível do projeto, a recomendação da revisão v3.0 é **aplicar apenas o núcleo cirúrgico abaixo** (restrito a 4 arquivos do backend, sem alterar bytes de protocolo existentes, sem reescrever o `SyncManager` e sem tocar no frontend):

### Passo 1 — `server_rust/src/midi/scheduler.rs` (Pacing garantido e fila $O(1)$)
1. Adicionar `interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);` logo após `tokio::time::interval(Duration::from_millis(tick_ms))` (`linha 138`) — **elimina matematicamente qualquer rajada/burst**.
2. Trocar `q0`, `q1` e `q2` de `Vec<Vec<u8>>` para `VecDeque<Vec<u8>>` (`pop_front()` em $O(1)$).
3. Em `enqueue` e `enqueue_batch` para prioridade `2` (`q2`), rejeitar/substituir caso `state.q2.len() >= 16` (teto rígido contra vazamento de memória).
4. Remover a chamada `sync_counter.begin_sync()` (`linhas 159–161`) para parar de descartar respostas legítimas da 01V96 após envios `0x10` (ou restringi-la exclusivamente caso exista flag explícita de loopback de teste).

### Passo 2 — `server_rust/src/network/connection.rs` (Fim do acúmulo em `q2`)
1. Em `iniciar_meter_loop` (`linhas 307–341`):
   - Pular o enfileiramento de meters se `this.sync_manager.is_busy()` **ou** se `!q2.is_empty()`.
   - Remover apenas a linha duplicada idêntica `[240, 67, 48, 62, 127, 33, 0, 0, 0, 0, 32, 247]` (`linhas 318–320`), mantendo intactos os outros 8 pacotes já validados em campo na 01V96.

### Passo 3 — `server_rust/src/network/sync_manager.rs` (Soltar Mutex, limpar `q2` e `pending_resync`)
1. Soltar `sched.state.lock().await` **antes** de `io.emit().await` e `tokio::time::sleep().await` nos loops das linhas `761–775` e `781–803`.
2. Limpar `q2` (`sched.clear(Some(2)).await`) no início de `fire`, `fire_manual_resync`, `fire_params_only` e `sync_names_only`.
3. Em `fire_params_only` (`linhas 271–320`), eliminar o `tokio::spawn` paralelo com 64 `stop_request` repetidos (unificando tudo no fluxo sequencial de `queue_all_params_inner`, que já envia `MasterMeter::build_stop_request()` no índice `[0]`).
4. Adicionar `pending_resync: AtomicBool`: se `fire_params_only` for chamado enquanto `self.is_busy()` (`is_syncing || is_syncing_fx`) for `true`, gravar `pending_resync = true` em vez de descartar silenciosamente; ao término completo do ciclo atual, se `pending_resync.swap(false)` for `true`, disparar um novo `fire_params_only` limpo.

### Passo 4 — `server_rust/src/socket_handlers.rs` (Proteção de `q0` durante Sync e limpeza no Recall)
1. Em `recallScene` (`linha 723`): chamar `scheduler_scene.clear(Some(2)).await` antes de enfileirar o SysEx de recall e limpar `state.fx_params.clear()` para não reter parâmetros de FX da cena anterior.
2. Em `requestFxMeters` (`linha 2545`), `focusFxSlot` (`linha 2561`) e nos envios MIDI de `requestDynamics` (`linhas 640–677`): adicionar guarda `if sync_manager.is_busy() { return; }` para que modais abertos em clientes nunca roubem a vazão do `MidiScheduler` em `q0` durante um Sync.

---

## 6. Backlog isolado (NÃO misturar no hotfix do Sync)

Itens reais confirmados pela auditoria que devem ser tratados **separadamente**, um por vez, apenas se/quando desejado:

1. **Nomes de `ST IN 1–4` (`state.rs:1171` vs `name_resolver.rs:112`):** alinhar o índice local (`32, 34, 36, 38` vs `32, 33, 34, 35`) para eliminar os pacotes extras de correção de nome no boot.
2. **Solo de AUX/BUS no Sync (`protocol.rs:182`):** adicionar o remapeamento `element = 47` em `build_request` igual ao que já existe em `build_change`.
3. **Decisão de produto em `recallScene` (`socket_handlers.rs:825`):** decidir se `fire_params_only` deve usar `force_names = true` (+2,8s para ler nomes físicos e escrever Custom Scene nos visores da 01V96) ou permanecer `false`.
4. **Modo Músico iOS (`socket.js:713–720`, `commit 2dec4b0`):** somente após validar a estabilidade do backend em produção, reavaliar a remoção do fallback `prevAuxVal` para permitir que cenas com AUX zerado (`-∞`) ou `OFF` atualizem na UI do músico.
5. **Remote MIDI (`remote_client.rs:152`):** adicionar `.abort()` na task irmã do `tokio::select!` ao desconectar (relevante apenas quando `remote_midi = true`).
