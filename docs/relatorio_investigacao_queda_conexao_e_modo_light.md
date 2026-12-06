# Relatório de Investigação: Quedas de Conexão em Mesa Instável (Nosso App vs. Yamaha Studio Manager) e Viabilidade do "Modo Light"

**Data:** 06/12/2026  
**Modo:** Investigação técnica (somente leitura e diagnóstico — nenhuma linha de código foi alterada)  
**Escopo analisado:** `server_rust` (motor MIDI, Watchdog, SyncManager, Rx Loop, MidiScheduler e WebSocket), frontend `public_new` (polling de modais e auto-conexão) e registros de protocolo MIDI do projeto (`docs/`)  

---

## 1. Resumo Executivo e Diagnóstico

O comportamento observado em campo — onde **ambos** os softwares (Yamaha Studio Manager e `01v96-remote-web`) travam no **Sync Inicial** dessa mesa específica, mas **apenas o nosso app continua caindo, travando e forçando re-syncs** durante o uso normal — tem explicação técnica exata no código-fonte.

**A mesa física dessa casa realmente tem um defeito de estabilidade na comunicação USB-MIDI** (que falha ao processar rajadas grandes/contínuas de SysEx, como o Sync Inicial pesado). Porém, a forma como o **Studio Manager** e o nosso **`server_rust`** reagem a essa instabilidade é completamente oposta:

1. **O Studio Manager "releva" engasgos e trabalha em modo leve contínuo:** quando o Sync Inicial falha ou é cancelado, ele mantém o painel operacional sem limpar o estado em memória; durante o uso normal, envia pedidos de meter apenas **~1 vez a cada 8 segundos** (aproveitando o streaming nativo da 01V96), nunca dispara re-syncs sozinho e **não possui Watchdog destrutivo**.
2. **O `server_rust` trabalha sob alta pressão contínua e com "suicídio automático":**
   - Mantém um **bombardeio ininterrupto de requisições de meter a cada `33ms`** (atingindo até o teto de **100 pacotes SysEx/s** no cabo MIDI, 24h por dia, mesmo sem nenhum cliente WebSocket conectado).
   - Se a mesa engasgar por **apenas 2 segundos** no meter de entrada, o servidor **dobra** a rajada (de 4 para 8 pacotes por ciclo), incluindo endereços extras de descoberta justamente quando a porta já está congestionada.
   - Se a mesa pausar a resposta por **5 segundos** (ou 15s durante sync), o **Watchdog mata e reinicia o processo inteiro (`server_rust.exe`)**, apaga toda a memória (`GlobalState`), derruba os navegadores e obriga a mesa defeituosa a enfrentar novamente o **Sync Inicial completo (~3.570 pacotes, incluindo 100 Bulk Dumps)** — criando uma **espiral infinita de travamento e re-sync**.

> [!IMPORTANT]
> **Conclusão de viabilidade do "Modo Light":**
> Implementar um **"Modo Light" (Modo Tolerante / Sem Resync)** é **totalmente viável, seguro e de baixo impacto** no código. Porque o protocolo `0x10` da Yamaha 01V96 funciona por eventos (sem exigir sync prévio para mover faders/EQ/mutes) e o `GlobalState` no Rust já é serializável via `serde_json`, é possível manter metros e controle bidirecional em tempo real com **~98% menos tráfego TX** e **zero resets automáticos**.

---

## 2. O que o Nosso App Faz que o Studio Manager NÃO Faz

Abaixo estão todos os pontos concretos encontrados no código que explicam por que o nosso app trava e reseta enquanto o Studio Manager permanece estável na mesma mesa defeituosa.

### 2.1. Polling de Meters Agressivo (~200x a 400x mais tráfego TX)

Na Yamaha 01V96, o pedido de meter (`F0 43 30 3E 0D 21 ... F7`) funciona como uma **assinatura de streaming temporizado** (~10 segundos de envio contínuo pela mesa), e não como uma leitura única — razão pela qual o próprio protocolo possui o comando de parada `MasterMeter::build_stop_request()` (`F0 43 30 3E 0D 21 7F ...`, em [`master_meter.rs`](file:///C:/PROJETOS/01v96-remote-web/server_rust/src/midi/master_meter.rs#L34-L36)).

- **Como o Studio Manager faz (comprovado em captura real do projeto):**  
  Conforme registrado em [`mapeamento_de_comandos.md`](file:///C:/PROJETOS/01v96-remote-web/docs/mapeamento_de_comandos.md#L634-L638) e [`PLANO_DE_IMPLEMENTACAO_DE_METERS.md`](file:///C:/PROJETOS/01v96-remote-web/docs/PLANO_DE_IMPLEMENTACAO_DE_METERS.md#L61-L69), a mesa envia pacotes contínuos `0D 21` entre `[00:12:06]` e `[00:12:09]`, enquanto o Studio Manager envia apenas **2 pacotes `0x30`** nesse trecho (renovação periódica espaçada por volta de **~8 segundos**, ~`0,25` a `0,5 pkt/s`, e apenas para as seções visíveis na tela).

- **Como o nosso `server_rust` faz:**  
  Em [`connection.rs`](file:///C:/PROJETOS/01v96-remote-web/server_rust/src/network/connection.rs#L283-L350) combinado com [`config.json`](file:///C:/PROJETOS/01v96-remote-web/config.json#L16) (`"meter_poll_interval_ms": 33`) e [`scheduler.rs`](file:///C:/PROJETOS/01v96-remote-web/server_rust/src/midi/scheduler.rs#L148-L182) (`"scheduler_tick_ms": 10`):
  - A cada `33ms` (~`30,3` vezes por segundo), `iniciar_meter_loop` enfileira **4 pacotes `0D 21`** no modo otimizado (Master + Inputs 1-32 + 2 bancos alternados de ST IN/FX/BUS/AUX) na fila `q2`.
  - Como o `MidiScheduler` drena **1 pacote a cada `10ms`**, os 4 pacotes levam `40ms` para sair, mantendo a fila TX constantemente ocupada com **~60 a 100 mensagens SysEx/segundo ininterruptamente**.
  - Além disso, o loop **nunca pausa quando há `0` clientes WebSocket conectados**: mesmo sem ninguém com o navegador aberto, o PC continua bombardeando a porta USB da mesa 24 horas por dia.

### 2.2. Efeito Cascata do "Fallback de Descoberta" após 2 Segundos

Em [`connection.rs`](file:///C:/PROJETOS/01v96-remote-web/server_rust/src/network/connection.rs#L331-L343) e [`connection.rs`](file:///C:/PROJETOS/01v96-remote-web/server_rust/src/network/connection.rs#L544-L611):

- Existe uma constante fixa `INPUT_METER_FALLBACK_TIMEOUT_MS = 2000` (2 segundos).
- Se a mesa defeituosa atrasar ou silenciar a resposta do meter de Inputs 1-32 por **mais de 2 segundos**, `should_fallback_input_meter` retorna `true` e o servidor volta para o **Modo Descoberta (`detected_input_meter_section = 0`)**.
- No Modo Descoberta (`build_meter_batch`), o lote **dobra de 4 para 8 pacotes por ciclo** (passando a enviar também `section = 26` e `section = 127` além da `13`, drenando em `80ms` a `10ms/pkt`).
- **Resultado prático:** no exato instante em que o controlador USB da mesa está sufocado, o servidor **dobra a carga de requisições TX** e adiciona endereços alternativos de descoberta no barramento.

### 2.3. Watchdog de 5 Segundos com "Suicídio de Processo"

Essa é a causa direta de o app "travar e ter que refazer o sync do zero" em qualquer oscilação da mesa:

- Em [`connection.rs`](file:///C:/PROJETOS/01v96-remote-web/server_rust/src/network/connection.rs#L298-L314): a cada `33ms`, o Watchdog verifica `now_ms() - last_activity > timeout`, usando [`config.json`](file:///C:/PROJETOS/01v96-remote-web/config.json#L14-L15):
  - `watchdog_normal_ms`: **`5000` ms (5 segundos)** em operação normal;
  - `watchdog_sync_ms`: **`15000` ms (15 segundos)** durante sync.
- Se a mesa falhar no USB-MIDI por 5 segundos sem enviar nenhum byte (mesmo que o cabo USB volte no segundo 6), o Watchdog **não tenta esperar nem reabrir apenas a porta MIDI**: ele dispara `this.shutdown_tx.try_send(())`.
- Em [`main.rs`](file:///C:/PROJETOS/01v96-remote-web/server_rust/src/main.rs#L284-L293), esse sinal executa um **shutdown graceful seguido de `spawn` de um novo `server_rust.exe` e `std::process::exit(0)`**.
- **Consequência imediata da morte do processo:**
  1. **100% do `GlobalState` em RAM é perdido** (faders, nomes, EQ, dinâmica, cenas em cache).
  2. Todos os celulares/tablets conectados perdem o WebSocket e ficam presos aguardando.
  3. Ao subir o novo processo (`boot::initialize_midi` -> `executar_conexao`), ele aguarda `5,5s` de cooldown e inicia **todo o Sync Inicial gigante novamente**.

> [!WARNING]
> **Outro agravante na detecção de queda do `midir`:**
> Em [`engine.rs`](file:///C:/PROJETOS/01v96-remote-web/server_rust/src/midi/engine.rs#L54-L66), `connect_ports` bloqueia a reabertura se `in_idx` e `out_idx` forem iguais aos já gravados (`"Already connected"`), e `MidiEngine::send` ([`engine.rs`](file:///C:/PROJETOS/01v96-remote-web/server_rust/src/midi/engine.rs#L124-L138)) apenas loga um `warn!` quando a escrita na porta falha — sem acionar reconexão limpa da porta em memória. Por isso a arquitetura atual depende de matar o executável inteiro no Watchdog para recuperar uma porta USB que desconectou/re-enumerou no Windows.

### 2.4. O Peso do Sync Inicial (~3.570 Pacotes, 100 Bulk Dumps) e Re-Syncs Automáticos

Quando `executar_conexao` ([`connection.rs`](file:///C:/PROJETOS/01v96-remote-web/server_rust/src/network/connection.rs#L422-L426)) chama `SyncManager::fire`, a mesa recebe **três ondas pesadas consecutivas** ([`sync_manager.rs`](file:///C:/PROJETOS/01v96-remote-web/server_rust/src/network/sync_manager.rs#L73-L211)):

1. **Fase 2 — Dump de Cenas (`sync_manager.rs:126-159`):**
   - `1` Bulk Dump do `edit_buffer` + `2` leituras de ID de cena + **`99` Bulk Dumps completos das cenas `1..=99` disparados a cada `50ms`**.
   - Solicitar 100 Bulk Dumps de memória em sequência faz o processador interno e o barramento USB da 01V96 serializarem **dezenas de kilobytes** de SysEx contínuo — **exatamente o ponto onde até o Studio Manager travou nessa mesa**.
2. **Fase 5 — Varredura Total de Parâmetros (`sync_manager.rs:456-853`):**
   - Enfileira um lote via `push_req` / `build_name_request` / `build_fx_*_request` com **`3.096` requisições `0x30` só de parâmetros** (confirmado no log de recall em [`relatorio_de_falso_sync.md`](file:///C:/PROJETOS/01v96-remote-web/docs/relatorio_de_falso_sync.md#L60), onde `force_names = false`), chegando a **~3.376+ requisições** no boot quando `force_names = true` (nomes letra por letra de canais e saídas). Tudo é enviado em blocos de `50` a cada `25ms` e drenado continuamente a `100 pkt/s` por **~31–34 segundos** + `3s` de espera.
   - Ao final, se houver nomes de Custom Scenes/Globais diferentes do visor físico, dispara correções de escrita `0x10` em background (`pending_corrections`).
3. **Fase 6 — Pipeline de Matriz FX (`sync_manager.rs:952-1029`):**
   - Mais **`8` requisições de FX Inputs** + **`90` requisições de FX Outputs** (`time_between_fxs_requests: 150ms`, ~15s adicionais).

Além do boot, **trocas de cena físicas** ([`midi_receiver.rs`](file:///C:/PROJETOS/01v96-remote-web/server_rust/src/midi_receiver.rs#L419-L422)) disparam `trigger_sync(true, "is_scene")` (novo `fire` completo, **incluindo os 99 Bulk Dumps de cena**!) e **trocas de cena pela web** ([`socket_handlers.rs`](file:///C:/PROJETOS/01v96-remote-web/server_rust/src/socket_handlers.rs#L834)) disparam `fire_params_only` (~3.000 requisições).

### 2.5. Bloqueio Total da Operação até `is_ready() == true`

Mesmo que a mesa ainda esteja respondendo aos meters e aceitando comandos `0x10`, o sistema bloqueia o uso até o fim do Sync Inicial:

- Em [`connection.rs`](file:///C:/PROJETOS/01v96-remote-web/server_rust/src/network/connection.rs#L316-L319): `iniciar_meter_loop` ignora todo o ciclo enquanto `!sync_manager.is_ready() || sync_manager.is_syncing()`.
- Em [`midi_receiver.rs`](file:///C:/PROJETOS/01v96-remote-web/server_rust/src/midi_receiver.rs#L327): a emissão de `meterData` para os navegadores é travada até `conn_mgr_recv.is_fully_synced()`.
- No **Studio Manager**, se o sync inicial trava ou é abortado, o app já está "pronto para operar": libera os meters e aceita comandos na hora. No **nosso app**, se o sync inicial engasgar aos 60%, `watchdog_sync_ms` (15s) derruba o processo e tudo recomeça do zero.

### 2.6. Picos Extras Durante Uso Normal (Modais, Notificações RX e Clientes Web)

Outros gatilhos de tráfego MIDI identificados durante operação normal:

- **Aba Dynamics aberta (`channel_setup_dynamics.js:79-85` -> `socket_handlers.rs:636-680`):** envia `requestDynamics` a cada **`100ms`**, gerando `10` a `20` pacotes SysEx/s na fila prioritária **`q0`**.
- **Modal de Efeitos aberto (`fx_core.js:406-442` -> `socket_handlers.rs:2644-2675`):** `requestFxMeters` dispara **`11` pacotes SysEx a cada `120ms`** (**`~91,6 pkt/s` na fila prioritária `q0`!**) + `focusFxSlot` a cada `2s`. Como `q0` tem prioridade absoluta sobre `q1`/`q2`, o modal de FX aberto quase monopoliza os `100 ticks/s` do scheduler.
- **Notificações de patch/efeitos vindas da mesa (`midi_receiver.rs:108-282`):** notificações `0x7F 0x50` disparam 4 leituras de algoritmo FX; notificações `section=13, group=2, element in [1,2,7,8,10]` podem disparar loop de **50 consultas de FX Outputs** (`(2,32) + (7,8) + (8,8) + (10,2)`) em `q0` se mais de uma notificação chegar em `< 500ms`.
- **Reconexão automática do navegador (`socket.js:1097-1103` -> `sidebar.js:1-6`):** sempre que um navegador carrega ou reconecta após queda de rede e recebe `portsList`, chama `conn()` -> `requestConnect`. Se o servidor estiver desconectado no momento, inicia `executar_conexao` imediatamente.

---

## 3. Resumo Comparativo e Anatomia da "Espiral de Reset"

| Aspecto Operacional | Yamaha Studio Manager | `01v96-remote-web` (`server_rust` atual) | Impacto em Mesa com USB-MIDI Instável |
| :--- | :--- | :--- | :--- |
| **Sync Inicial** | Pesado (trava nessa mesa com defeito, igual ao nosso app) | ~3.570 pacotes (**100 Bulk Dumps** + parâmetros + FX, ~50–55s) | Ambos engasgam se a interface USB da mesa perder pacotes de dump |
| **Uso após falha no Sync Inicial** | **Permite usar sem sync completo** (meters + faders/edição livres) | **Bloqueado** (`!is_ready()` trava meters; Watchdog mata em `15s`) | Studio Manager segue operável; nosso app entra em loop de reinício |
| **Polling normal de Meters** | **~1x a cada ~8s** (~0,25–0,5 pkt/s TX, renovando streaming da mesa) | **A cada `33ms`** (4 pkt -> até **100 pkt/s TX**, 24h mesmo com 0 clientes) | Nosso app gera ~200x–400x mais tráfego TX constante no cabo USB |
| **Engasgo de 2 segundos** | Apenas aguarda o próximo ciclo sem aumentar carga | **Dobra lote para 8 pkt/ciclo** (`INPUT_METER_FALLBACK_TIMEOUT_MS = 2000`) | Satura ainda mais uma mesa já engasgada |
| **Silêncio de 5 segundos** | Tolera em silêncio e continua com o estado na tela | **Watchdog mata `server_rust.exe`** (`5.000ms`), limpa RAM e reinicia | Apaga memória e força novo Sync Inicial completo |
| **Recall de Cena Físico** | Atualiza pontualmente / opcional | `trigger_sync` automático (**inclui 99 Bulk Dumps de cena!**) | Risco alto de travar a mesa física durante show após recall físico |

```mermaid
sequenceDiagram
    participant U as "Operador (Navegador)"
    participant S as "server_rust (Modo Atual)"
    participant WD as "Watchdog (5s / 15s)"
    participant M as "Yamaha 01V96 (USB-MIDI Instável)"

    S->>M: "Boot / Sync Inicial (~100 Bulk Dumps + ~3.376 params + 98 FX)"
    Note over M: "Mesa engasga na rajada pesada ou pausa RX > 2s"
    S->>M: "Meter Loop (33ms -> 4 a 8 pkt/ciclo = ~100 pkt/s TX)"
    M--xS: "Silêncio momentâneo > 5s (ou falha na porta USB)"
    WD->>S: "shutdown_tx.try_send(()) — Mata processo inteiro!"
    S--xU: "WebSocket cai + GlobalState em RAM apagado"
    Note over S: "Novo processo sobe em segundos (in_idx=2, out_idx=3)"
    S->>M: "Reinicia ciclo: Cooldown 5,5s + Novo Sync Completo (~3.570+ pkts)"
    Note over M,S: "Espiral da Morte: quanto mais a mesa engasga, mais resets e syncs ela recebe"
```

---

## 4. Análise de Viabilidade do "Modo Light" (Modo Estabilidade / Sem Resync)

**Veredito técnico: Altamente viável, seguro e de implementação enxuta.**

### 4.1. Por que funciona tão bem tecnicamente na Yamaha 01V96?

Dois fatos arquiteturais tornam esse modo natural para o sistema:

1. **Comandos em tempo real (`0x10`) independem de Sync Inicial:**  
   Tanto a mesa quanto o `server_rust` trabalham por eventos incrementais (`ParsedMidi::ControlChange` em [`midi_receiver.rs`](file:///C:/PROJETOS/01v96-remote-web/server_rust/src/midi_receiver.rs#L373-L418) e os envios em `socket_handlers.rs`). Quando o operador move um fader na mesa, a 01V96 envia espontaneamente o `0x10` e a tela atualiza na hora; quando move no navegador, o servidor envia `0x10` e o fader físico obedece na hora — **sem precisar ter feito sync antes**.
2. **O `GlobalState` no Rust já tem serialização JSON pronta:**  
   Em [`state.rs`](file:///C:/PROJETOS/01v96-remote-web/server_rust/src/state.rs#L179-L223), `GlobalState` já implementa `Serialize` e `Deserialize` completos (usado hoje para emitir `"sync"` ao navegador). Gravar o último estado válido em disco (ex.: `data/light_state_cache.json`) e recarregá-lo no boot leva milissegundos (`serde_json`), evitando tela zerada mesmo se o servidor ou o computador precisarem reiniciar. *(Observação técnica: apenas `scene_manager` e `locked_channels` têm `#[serde(skip)]` em `GlobalState`, podendo ser mantidos com defaults ou salvos junto em um pequeno wrapper de cache se desejado).*

### 4.2. Arquitetura Proposta para o Modo Light (4 Pilares)

```mermaid
flowchart TD
    A["Boot / Conexao MIDI (Modo Light Ativo)"] --> B{"Existe cache em disco ou Sync Enxuto 1x?"}
    B -->|"Carrega Snapshot"| C["GlobalState populado instantaneamente (sync_manager.ready = true)"]
    B -->|"Sync Enxuto 1x (opcional)"| D["Pula 99 Bulk Dumps de cenas; pacing lento (20-25ms/pkt)"]
    D --> C
    C --> E["Operacao Livre: Faders, Mutes, EQ, Aux (0x10) + Meters Leves (~3s/ciclo)"]
    E --> F{"Porta USB-MIDI falhou ou silenciou?"}
    F -->|"Silencio temporario (cabo voltou)"| E
    F -->|"Handle Windows morreu (Send Error)"| G["Reabertura Silenciosa da Porta (reopen_ports_in_place)"]
    G -->|"Mantem GlobalState e WebSockets intactos (SEM resync!)"| E
```

#### Pilar 1 — Fim do Watchdog Suicida + Reabertura Silenciosa de Porta em Memória
- **Em Modo Light, desativar completamente `shutdown_tx` no Watchdog:** silêncios de 5s, 15s ou 1 minuto nunca reiniciam o servidor nem apagam o `GlobalState`.
- **Detecção inteligente de queda real do driver USB no Windows:** adicionar no `MidiEngine` uma detecção quando `out.send()` retornar erro repetido (ou se passar de um limiar sem RX + botão/ação), chamando um método novo de **reconexão de porta in-place** (`close` + `open` ignorando o bloqueio `"Already connected"` de `engine.rs:60`), **mantendo `GlobalState`, clientes WebSocket e estado `ready = true` intactos**.

#### Pilar 2 — "Sync Único + Snapshot" e/ou Entrada Direta Sem Sync ("Bypass Sync")
O usuário pode escolher (ou combinar) duas estratégias já no boot:
- **Snapshot Persistente em Disco (`light_state_cache.json`):** sempre que um sync completo (ou parcial) concluir, ou periodicamente a cada poucos segundos após alterações `0x10`, grava o estado atual da mesa no disco. Se o cabo cair ou o servidor abrir depois, os faders, nomes, EQs e auxs já aparecem preenchidos com o último estado conhecido.
- **Sync Inicial Enxuto (opcional) ou "Entrar sem Sync":**
  - **Entrar sem Sync (idêntico ao que salvou seu uso no Studio Manager):** marca `is_ready = true` e `is_fully_synced = true` imediatamente após abrir a porta MIDI, carregando o último snapshot salvo e já liberando **meters e controle em tempo real** no segundo 0 — zerando a chance de travar no sync de boot.
  - **Sync Enxuto sob demanda (botão manual):** se quiser puxar o estado atual da mesa quando ela estiver estável, um perfil enxuto pode **pular os 99 Bulk Dumps de cenas** (Fase 2) e o **FX Sync** (Fase 6), aumentando o `scheduler_tick_ms` (ex.: `20–25ms` em vez de `10ms`) para respeitar a folga do USB degradado.

#### Pilar 3 — Meters Leves no Padrão Studio Manager (~98% menos tráfego TX)
- Como a 01V96 faz streaming automático dos meters por ~10s ao receber um `0D 21`:
  - Trocar o envio contínuo de `33ms` por **renovação leve a cada `2.500ms`–`4.000ms`** (~`1` a `2 pkt/s` em vez de `100 pkt/s`)!
  - Travar `section = 13` (padrão nativo da 01V96) no Modo Light para **nunca disparar o Modo Descoberta de 8 pacotes** caso um pacote atrase 2 segundos.
  - **Pausar o envio quando não houver nenhum cliente conectado** ao Socket.IO.
  - *Resultado:* os medidores (VU) na tela continuam mexendo fluido a 30–60 FPS (pois quem dita o FPS visual é o stream de respostas `0D 21` que a mesa já manda sozinha!), mas o servidor para de inundar o cabo USB de ida.

#### Pilar 4 — Bloqueio de Re-Syncs Automáticos e Modais Pesados
- Desabilitar `trigger_sync` automático em `PhysicalSceneRecall` (`midi_receiver.rs:421`) no Modo Light (no máximo atualizar o índice/nome da cena ou notificar na UI sem disparar ~3.570 pacotes no meio de um evento).
- Em `requestFxMeters` (`fx_core.js` / `socket_handlers.rs:2644`) e `requestDynamics` (`channel_setup_dynamics.js`), em Modo Light reduzir o polling de `100–120ms` para `500–1000ms` (ou pausar se não estiver visível) para evitar picos de `91 pkt/s` na fila `q0`.

### 4.3. O que funciona 100% vs. Limitações Conhecidas (Transparência)

| Funcionalidade no Modo Light | Comportamento Esperado | Observações / Ressalvas |
| :--- | :--- | :--- |
| **Áudio físico da mesa** | 100% intacto | Nunca sofre impacto por MIDI/USB |
| **Faders, Mutes (ON), Pan, Aux Sends, EQ, Dynamics via App -> Mesa** | **Funciona normalmente (`0x10`)** | Basta a porta USB-MIDI estar aberta; se cair e voltar sozinha in-place, continua respondendo |
| **Movimentos físicos na Mesa -> App** | **Funciona normalmente (`0x10`)** | Qualquer knob/fader tocado na mesa atualiza a tela imediatamente |
| **Meters na tela (Canais, Master, Bus, Aux)** | **Funcionam normalmente** | A 01V96 mantém o stream contínuo com apenas 1 renovação leve a cada poucos segundos |
| **Queda momentânea sem resetar o app** | **Zero queda da tela / Zero re-sync** | O app não reinicia o processo nem limpa faders da memória |
| **Alteração física NA MESA enquanto o cabo USB estiver caído** | **Fica desatualizada só para aquele parâmetro** | Como não haverá resync automático quando o USB voltar, um fader mexido *durante os segundos fora do ar* só sincroniza na tela quando for movido de novo (ou com Sync Manual sob demanda) |
| **Recall de Cena física no Modo Light (sem resync)** | **Mudanças internas da cena não serão puxadas todas de uma vez** | Como proteção contra travar a mesa no show, trocar de cena sem re-sync deixa os faders visuais no cache anterior (ou exige clique opcional em "Sync Manual Enxuto" caso o usuário queira ler na hora) |

### 4.4. Nota sobre Ajustes em `config.json` (Sem Código Novo) vs. Implementação Real

Caso queira testar um alívio imediato antes de implementar o Modo Light no código, vale entender exatamente **até onde `config.json` resolve e onde ele bate na parede**:

- O que **`config.json` já permite aliviar parcialmente hoje**:
  - Subir `watchdog_normal_ms` (ex.: `5000` -> `30000`) e `watchdog_sync_ms` (ex.: `15000` -> `60000`) evita que pequenas engasgadas de 5–10s matem o servidor.
  - Subir `scheduler_tick_ms` (ex.: `10` -> `15` ou `20`) dá mais respiro entre mensagens SysEx enviadas para a porta USB da mesa.
  - Subir `meter_poll_interval_ms` (ex.: `33` -> `1000`) reduz drasticamente o tráfego de meters **sem estourar o limite de 2 segundos**.
- **Por que só `config.json` NÃO resolve sozinho (exigindo o código do Modo Light):**
  1. Em `connection.rs:544`, `INPUT_METER_FALLBACK_TIMEOUT_MS = 2000` é **fixo no código**: se tentar usar `meter_poll_interval_ms` de `3000`–`4000ms` como no Studio Manager só pelo JSON, o sistema entra em falso fallback de descoberta toda vez que passar de 2s.
  2. Se a porta USB realmente cair no Windows, o Watchdog alto não mata o processo, mas `MidiEngine` **não reabre a porta MIDI sozinho** (fica sem transmitir até reiniciar).
  3. O **Sync Inicial continua obrigatório e bloqueante (`!is_ready()`)**, incluindo os **99 Bulk Dumps de cena** (`sync_manager.rs:139`) — se essa mesa falhar no boot sync, continuará sem liberar os meters até travar.

### 4.5. Estimativa de Impacto e Esforço (Quando Decidir Implementar)

A implementação pode ser totalmente isolada atrás de uma flag (ex.: `"light_mode": false` por padrão no `config.json`), garantindo **zero impacto para a mesa saudável da outra casa**:

- **Backend (`server_rust`, ~4–5 pontos pontuais):**
  - `config.rs`: flag `light_mode` + opção de carregar snapshot inicial / pular sync inicial.
  - `midi/engine.rs`: método `reconnect_ports_in_place(...)` e flag simples indicando erro de envio MIDI para disparar reabertura silenciosa sem `exit(0)`.
  - `network/connection.rs`: guarda de `light_mode` no Watchdog (não chamar `shutdown_tx`), intervalo leve de renovação de meters (`~3000ms`) fixado em `section = 13` e pausa sem clientes conectados, além de liberar `is_ready = true` no boot light.
  - `network/sync_manager.rs` e `state.rs`: helpers simples `save_light_snapshot` / `load_light_snapshot` + opção de pular Bulk Dumps de cenas no sync sob demanda.
  - `midi_receiver.rs`: no `light_mode`, não disparar `trigger_sync` automático pesado em `PhysicalSceneRecall`.
- **Frontend (`public_new`, opcional / mínimo):**
  - Um indicador discreto de **"MODO LIGHT"** (ou botão **"Entrar sem Sync"** quando o sync demorar/travar na barra de progresso), mantendo todo o restante da interface exatamente igual.
