# Relatório de Revisão — Sistema de Pacotes, ControlOutbox, Rampa MIDI, NudgeGuard e Sync Não-Destrutivo

> **Tipo:** revisão de implementação (não é um novo plano)
> **Data:** 12/12/2026
> **Fonte de verdade:** `docs/plano_de_implementacao_sistema_de_pacotes.md`
> **Commits de referência:** `305fc57` (Fase 1) → `1d5e833` (build atual), passando por `e0d4d1e`/`f4ff460` (Fase 2), `caa3f56` (Fase 3), `32309c6` (Fase 4), `fbbfcd5`/`1acc840` (Fase 5), `2f0f511` (Fase 6), `2e02457` (fix de eco).
> **Escopo:** verificar se o que foi proposto nas 6 fases foi feito, apontar bugs/inconsistências e avaliar o risco de quebra em produção.

---

## 1. Resumo executivo

A implementação segue o plano com boa fidelidade. As seis fases estão presentes, o backend compila e a suíte Rust passa inteira (**70/70**), e os arquivos JS alterados passam no `node --check`. As peças mais críticas (outbox idêntico nos dois frontends, NudgeGuard, OverlayInfo persistente/toast, `controlBatch` + ACK, rampa com cancelamento conservador) estão implementadas de verdade, não só documentadas.

**Veredito:** tecnicamente subível. O achado A-01 (sync in-place incompleto) foi corrigido depois desta revisão inicial; os demais achados continuam abertos. O ponto que motivou a correção é o `sync` não-destrutivo da Fase 6: ele deixou de reconstruir a UI em toda reconexão, mas só reconciliava uma parte dos campos do canal no lugar. O restante (phase, insert, stereo, buses, EQ/comp/gate, aux pre/post etc.) continuava dependendo do `initUI()` que agora não roda. Ou seja, o sync continua trazendo o estado do servidor para o `GlobalState` local, mas a tela podia não refletir tudo o que chegou.

Os demais achados são de severidade média/baixa: inconsistência antiga no índice de ST IN, default `midi_ramp_always=true` divergindo do `config.json` (`false`), tuning inicial sem `sanitized()`, preservação de pendência incompleta para pan de mixes/buses e acoplamento de deploy entre outbox novo e servidor novo.

---

## 2. Validações executadas

| Validação | Comando | Resultado |
| :--- | :--- | :--- |
| Testes Rust | `cargo test -p server_rust` | **70 passed, 0 failed** (0.32 s) |
| Sintaxe JS | `node --check` nos 10 JS principais alterados | **OK** (outbox, nudge_guard, overlay_info, socket, channel_strip nos dois frontends) |
| YAML dos temas | parse com `js-yaml` vendorizado | **OK** nos dois; 18 chaves em `overlay_info:` |
| Paridade de arquivos | hash SHA-256 | `control_outbox.js` idêntico; `nudge_guard.js` difere só em 1 comentário |
| Uso ao vivo | mesa 01V96 + celular/tablet | **não executado** nesta revisão |

> Observação: o `cargo test` retorna código 1 no PowerShell apenas por causa do aviso de `profile` do workspace indo para stderr; o resultado dos testes em si é `ok. 70 passed`.

**Não foi possível reproduzir:** os harnesses Node citados no plano (46 asserções do outbox, 12/frontend do sync, 53 do nudge). Eles não estão versionados no repositório e foram temporários. As alegações de "0 falhas" nesses harnesses, portanto, não são auditáveis hoje.

---

## 3. Conformidade por fase

| Fase | Status | O que foi confirmado | Desvios / observações |
| :--- | :--- | :--- | :--- |
| **1 — Config dinâmica + hot-reload** | ✅ Implementada | `control_config.rs` com 9 campos, `serde(default)`, `sanitized()`, `parse`/`apply` separados, watcher de 2 s com mtime + 50 ms, JSON inválido não derruba o servidor e faz broadcast de `controlConfigUpdated`; `AppConfig` com os 9 campos + migração idempotente; `portsList` com `midiConnected` e `controlConfig` (chaves aditivas, bloco `sync` intocado). | Tuning inicial (`From<&AppConfig>`) **não** passa por `sanitized()`; migração grava `midi_ramp_always=true` (ver A-03/A-04). |
| **2 — Rampa + `controlBatch`** | ✅ Implementada | `midi/ramp.rs` com `RampKey`/`RampKind`, `ParamScale`, classificação, curva raw↔dB, `plan_ramp_steps` puro, `RampManager` com token/eco/2 confirmações; `state.rs` com leitores; helpers `execute_*`; listener `controlBatch` com dedupe (última vence) e ACK sempre; `skipSync`; `midi_receiver` alimentando `on_physical_midi_in`; wiring no `main.rs`. | `skipSync` não é enviado por nenhum frontend (ver A-08); `controlBatch` não tem teto de itens (A-13). |
| **3 — OverlayInfo + temas** | ✅ Implementada | Seção `overlay_info:` nos dois YAML (18 chaves, comentários preservados), 18 CSS vars no `ThemeEngine`, CSS modular em `overlay_info.css`, bloco duplicado removido de `public_new/style.css`, variantes `warning`/`reconnecting`, camada persistente vs toast com prioridade `reconnecting > sync > toast`, `hide('sync')` no `syncStatus`, correção de argumentos em `macros.js` (ambos), cache-busting. | `shadow: none` e `bg_color: '#000000'` divergem do plano (`0 8px 24px...` e `#0a0a0a`) — só visual (A-09); `color-mix`/`gap` em navegadores antigos (A-10); `innerHTML` em mensagens (A-14, pré-existente). |
| **4 — NudgeGuard + destroy** | ✅ Implementada | `nudge_guard.js` nos dois frontends (paridade, só comentário difere), listeners globais `pointerup`/`pointercancel`/`blur`/`visibilitychange`/`disconnect`, `createAutoRepeat` com watchdog de 10 s; `ChannelStrip` com correção do vazamento de `nudgeInterval`, checagem de `isConnected`, `_activeNudgeStops` e `destroy()`; views chamam `_destroyAllStrips()`; `initUI()` chama `stopAll('initUI')` nos dois; `onpointercancel` em compressor/gate/Q dos dois; `fx_core` para o stepper antes de `renderModal()`. | Sem harness versionado; regressão do bug original não foi reproduzida automatizada nesta revisão. |
| **5 — ControlOutbox** | ✅ Implementada | `control_outbox.js` idêntico nos dois frontends; grupos A/B/C/D; coalescing por chave; leading-edge por microtask + janela de 60 ms; 1 lote em voo; ACK/TTL/reenvio idempotente; limpeza de `sendBuffer`; banner `reconnecting` sem alarme em aba oculta; dreno no sync + fallback de 600 ms; `smooth` só no dreno offline/pedido explícito; guarda contra duplo hook do WASM; ordem de scripts; `controlConfig`/`controlConfigUpdated`. | Retry em `ok:false` sem backoff (A-07); acoplamento outbox ↔ servidor (A-06); entradas criadas online não viram `fromOffline` no disconnect (A-11). |
| **6 — Sync não-destrutivo** | ⚠️ Implementada, com lacuna relevante | Snapshot de `paired` + `hadRenderedUI`; preservação de pendências no estado e no `updateUI`/pan; `initUI()` condicional; `onSyncComplete()`; `conn()` condicionado a `midiConnected !== true`. | **Reconciliação in-place incompleta (A-01)**; pan de mixes/buses não preservado (A-05); índice ST IN inconsistente (A-02); caso `is_syncing` depende do `SyncManager` terminar (sem sync parcial). |

---

## 4. Achados

Severidade: **Alto** = pode levar a estado errado em produção; **Médio** = comportamento incorreto/perda de gesto em cenário real; **Baixo** = robustez/consistência/visual.

### A-01 — Alto — `sync` in-place não reconcilia todo o estado do canal

- **Status:** ✅ corrigido em 12/12/2026 (verificação unitária; falta validação ao vivo com a mesa).
- **Evidência:** `public_new/modules/services/socket.js:962-979` e `public/modules/socket.js:914-925`. O caminho "sem rebuild" chama `updateUI(...)` para fader/on/solo, atualiza pan indicator, `checkMasterSoloIndicator`, badges de patch, locks, `PatchRegistry` e routing. Mas `ChannelState` (`server_rust/src/state.rs:58`) carrega também `phase`, `att`, `insert`, `buses`, `stereo`, `eq`, `comp`, `gate`, `pairedWith`, `auxNOn`/pre etc. Só o `initUI()` (`public_new/modules/components/channel_strip.js:3114+`) pinta esses campos.
- **Impacto:** após reconexão (ou qualquer sync com UI já renderizada), a tela pode divergir da mesa para phase, insert, roteamento de bus, stereo, EQ/dinâmica, pré/pós de aux. O operador decide em cima de estado velho.
- **Correção aplicada:** o `sync` agora calcula também uma **assinatura estrutural** do estado (todos os campos que o caminho in-place não reconcilia, ignorando os que ele já atualiza: value/on/solo/pan, patch, nomes e auxN) e reconstrói a UI quando essa assinatura muda. Implementado nos dois `socket.js`. Verificado com `node --check` e um teste que extrai o bloco real dos dois arquivos e cobre: estabilidade da assinatura, detecção de mudança em EQ, insert, bus assign, stereo, comp, gate e pareamento, e ignorância dos campos reconciliados in-place (inclusive valor circular não lançando). Não foi validado ao vivo com a 01V96.

### A-02 — Médio — Índice de ST IN inconsistente no `sync`

- **Evidência:** `socket.js` usa `globalId = (i >= 32) ? 60 + (i - 32) * 2 : i` para `updateUI`, enquanto `updateUI` (`channel_strip.js:2315-2318`) mapeia `60..67` para `channelStates[32 + (ch - 60)]` e `st{floor((ch-60)/2)}`; o loop de pan usa `60 + (i - 32)`; o `initUI` de outs usa `stCh = 32 + i*2` / `globalId = 60 + i*2`.
- **Impacto:** strips de ST IN podem receber valor do par errado, e os pares 2..4 podem ficar sem atualização. É um problema antigo, mas a Fase 6 o expõe mais porque não reconstrói mais a UI.
- **Recomendação:** unificar o domínio de índices (canal mono 32..39 vs par estéreo st0..st3) em um único helper e cobrir com teste de 4 pares com valores distintos.

### A-03 — Médio — `midi_ramp_always` default `true` diverge da decisão pós-teste ao vivo

- **Evidência:** `control_config.rs:51-53` (`default_midi_ramp_always() -> true`), `config.rs:112` (migração usa esse default), `control_outbox.js:32` (`rampAlways: true`); `config.json` está `false`; o próprio plano registra "Pós-Fase 5... `midi_ramp_always=false`".
- **Impacto:** um `config.json` antigo/sem a chave, ou um deploy sem o config atualizado, volta a rampear arrasto online — exatamente o comportamento rejeitado nos testes ao vivo.
- **Recomendação:** alinhar o default e a migração para `false`, ou documentar que o valor de produção depende do `config.json` versionado.

### A-04 — Médio — Tuning inicial não passa por `sanitized()`

- **Evidência:** `main.rs:145-147` constrói `ControlTuningConfig::from(&app_config)`; `sanitized()` só é aplicado em `parse_tuning_config` (hot-reload). O watcher só reaplica quando o mtime muda.
- **Impacto:** valores fora da faixa no `config.json` valem no boot até alguém salvar o arquivo de novo. Ex.: `control_outbox_ttl_ms: 0` desliga na prática TTL/coalescing; `midi_ramp_max_steps` alto gera rampas longas.
- **Recomendação:** aplicar `.sanitized()` ao construir o estado compartilhado no boot.

### A-05 — Médio — Preservação de pendência incompleta (pan de mixes/buses, solo de ST IN/master)

- **Evidência:** no `sync` só há `__panPend([i, stGlobalCh])` para canais e `__panPend([52, 'master'])` para master. `outs_view.js` emite `setPan` com `gId`/`gId+1` para buses (`44+i`), mixes (`36+i`) e ST IN (`60+2i`). Para solo, canais verificam `i`, mixes `40+i`, buses `48+i`, mas ST IN em outros pontos usa `60+2i` e o master não é checado.
- **Impacto:** o último gesto do usuário em pan de mix/bus pode ser sobrescrito pelo sync. Não quebra a mesa, mas contraria o objetivo da Fase 6.
- **Recomendação:** centralizar a conversão "id do emissor → chave de pendência" e cobrir todos os emissores.

### A-06 — Médio — Acoplamento de deploy entre frontend novo e servidor novo

- **Evidência:** o outbox só confirma um lote com `controlBatchAck`; um servidor antigo (sem o listener `controlBatch`) não responde. Não há detecção de capacidade.
- **Impacto:** se um navegador cachear o JS novo e o servidor ainda for o antigo (ou vice-versa), os controles ficam presos no outbox e expiram em ~4 s sem efeito. O `?v=` reduz, mas não elimina cache intermediário.
- **Recomendação:** handshake de versão/capacidade em `portsList` (ex.: `controlBatchSupported`) e fallback para os eventos legados se o servidor não suportar.

### A-07 — Baixo/Médio — Retry em `ok:false` sem backoff

- **Evidência:** `control_outbox.js:227-234` (`handleAck`) restaura as entradas e chama `scheduleFlush()` imediatamente quando o servidor rejeita (`ok:false`).
- **Impacto:** uma rejeição persistente (ex.: setup incompleto, `require_setup` falso) gera reenvios rápidos até o TTL expirar, com log/`setupRequired` no servidor.
- **Recomendação:** descartar no `ok:false` (é rejeição, não perda de ACK) ou aplicar backoff.

### A-08 — Baixo — `skipSync` implementado e sem chamador

- **Evidência:** `server_rust/src/socket_handlers.rs:1765-1776`; nenhum `skipSync` emitido por `public_new/` ou `public/`.
- **Impacto:** código morto; a Fase 6 resolveu o duplo sync condicionando `conn()` a `midiConnected`, tornando o `skipSync` redundante.
- **Recomendação:** remover ou registrar a intenção de uso futuro.

### A-09 — Baixo — Desvios visuais do YAML em relação ao plano

- **Evidência:** `default.yaml` (ambos) usa `shadow: none` (plano: `0 8px 24px rgba(0,0,0,0.6)`) e `bg_color: '#000000'` (plano: `#0a0a0a`).
- **Impacto:** apenas aparência; o resto dos 18 tokens confere.
- **Recomendação:** atualizar o plano ou o YAML para que a documentação não minta.

### A-10 — Baixo — Recursos CSS modernos em navegadores antigos

- **Evidência:** `overlay_info.css` usa `color-mix()` e `gap` em flex.
- **Impacto:** `color-mix` tem fallback imediatamente antes (ok); `gap` é ignorado em iOS 10.3/Safari 10, encostando ícone e texto. Cosmético.
- **Recomendação:** se dispositivos antigos importam, usar `margin-right` como fallback.

### A-11 — Baixo — Entradas criadas online não são marcadas offline no disconnect

- **Evidência:** `onDisconnect` restaura só o lote em voo com `fromOffline: true`; o `pendingMap` mantém `fromOffline` original.
- **Impacto:** no dreno pós-reconexão esses itens vão com `smooth:false` (sem rampa) e sem janela de eco. Funcional, mas não é o comportamento "dreno offline = smooth" descrito.
- **Recomendação:** marcar `fromOffline = true` em todas as pendências no disconnect.

### A-12 — Baixo — Ordenação entre ação crítica e pendências de controle

- **Evidência:** Grupo B (ex.: `recallScene`) vai direto por `rawEmit`, enquanto itens do Grupo A ainda pendentes são drenados depois.
- **Impacto:** um valor de fader pendente de antes do recall pode ser aplicado depois da cena, sobrescrevendo parte dela. Janela pequena, mas real.
- **Recomendação:** ao executar ação crítica, invalidar/limpar pendências das chaves afetadas (ou enfileirar a ação após o flush).

### A-13 — Baixo — `controlBatch` sem teto de itens

- **Evidência:** `socket_handlers.rs:272-279` aceita o array inteiro.
- **Impacto:** cliente confiável hoje; um bug ou cliente malicioso pode disparar CPU/MIDI em sequência. Não é bloqueante.
- **Recomendação:** limitar (ex.: 64 itens) e ACK `ok:false` acima disso.

### A-14 — Baixo (pré-existente) — `OverlayInfo` usa `innerHTML` com mensagens

- **Evidência:** `overlay_info.js:98` monta `innerHTML` com `current.message`; mensagens incluem nomes de cena/canal.
- **Impacto:** injeção de HTML se um nome contiver markup. Já era assim antes da Fase 3.
- **Recomendação:** usar `textContent` no `<span>` da mensagem.

### A-15 — Baixo/Edge — Troca de host (Tauri) pode não disparar `disconnect` ao outbox

- **Evidência:** `SocketProxy.connect()` remove os listeners do raw antes de `disconnect()` e não seta `connected = false` imediatamente (`globals.js:110-117`).
- **Impacto:** lote em voo espera o timeout de ACK; `sendBuffer` não é limpo na troca de host. Só afeta o modo desktop/Tauri.
- **Recomendação:** setar `connected=false` e emitir disconnect lógico antes de recriar o raw.

### A-16 — Processo — Harnesses JS não versionados

- **Evidência:** nenhum teste JS do outbox/sync/nudge no repositório; `tmp/` contém apenas backups.
- **Impacto:** as validações citadas no plano não são reproduzíveis; regressões futuras ficam sem rede de segurança.
- **Recomendação:** versionar os harnesses (ou convertê-los em testes Node com mocks) junto do código.

---

## 5. O que ainda falta ver

1. **Reproduzir A-01:** reconectar com outro cliente alterando phase/insert/stereo e comparar UI vs mesa.
2. **Fechar A-02:** confirmar na mesa (ou com um teste determinístico) o mapeamento correto de ST IN e unificar os índices.
3. **Revalidar A-03/A-04:** decidir se o default é `false` e sanitizar no boot.
4. Revisar com calma os arquivos legados de `public/` das Fases 3 e 4 (eq, dynamics, volume_geral, auxs_sends) que foram verificados por amostragem.
5. Testar o hot-reload com JSON inválido no processo real (o teste cobre o parse, não o loop do watcher).
6. Conferir `sendBuffer` na versão exata do `socket.io-client` em uso.
7. Passada visual do overlay em dispositivo antigo (iOS 10.3) e do comportamento do banner em aba oculta.
8. Rodar o sistema ao vivo com a mesa por um período contínuo (o próprio plano já previa essa etapa).

---

## 6. O que está sólido

- Backend: `cargo test` 70/70; `controlBatch` responde ACK sempre (inclusive lote vazio ou sem setup); dedupe por chave com última ocorrência vencendo; rampa com token monotônico, histórico de eco e cancelamento só após 2 divergências.
- Hot-reload: JSON inválido não altera o estado anterior; broadcast só quando o valor efetivo muda.
- Frontend: outbox realmente idêntico nos dois frontends; classificações A/B/C/D coerentes com o plano; toggle nunca recebe `smooth`; limpeza de `sendBuffer`; banner sem alarme falso em aba oculta.
- Nudge: guarda global com watchdog de 10 s, `destroy()` chamado antes de limpar DOM nas views V2, `stopAll('initUI')` nos dois frontends e `onpointercancel` nos botões de dinâmica/Q.
- Overlay: prioridade persistente correta (`reconnecting > sync > toast`), `hide()` preserva `reconnecting`, e os 18 tokens dos dois YAML foram parseados com sucesso.

---

## 7. Anexo — Comandos usados

```powershell
cargo test -p server_rust
node --check public_new\modules\services\control_outbox.js
node --check public\modules\control_outbox.js
node --check public_new\modules\services\socket.js
node --check public\modules\socket.js
node -e "const y=require('./public_new/vendor/js-yaml/js-yaml.min.js'); ..."  # valida os dois default.yaml
Get-FileHash public_new\modules\services\control_outbox.js, public\modules\control_outbox.js
```

Nenhum processo `server_rust` em execução foi encerrado ou reiniciado durante esta revisão.
