# Auditoria Técnica — Sistema de Temas e Migração `/new/` → `/`

> **Tipo:** auditoria adversarial independente (Tech Lead + QA Chefe)
> **Data:** 21/12/2026
> **Commits de referência:** `58434f7` (retry de tema, `source=public_new` e `no-cache` em `/new`), `721e761` (binário release compilado) e diff pendente no working tree (6 arquivos)
> **Escopo:** `public_new/index.html`, `public_new/themes-admin.html`, `public_new/modules/services/theme-engine.js`, `public_new/modules/services/theme-manager.js`, `public_new/modules/components/theme-editor.js`, `server_rust/src/api/themes.rs` e pontos de integração (`socket.js`, `host_manager.js`, `connection_service.js`, `config.json`, `public/`, `data/shared/themes/`, `src-tauri/`).
> **Status:** apenas relatório — nenhum arquivo de código foi alterado nesta auditoria.

---

## 1. Resumo Executivo & Visão de Tech Lead

- **Escopo auditado:** 6 arquivos modificados no workspace (`432+ / 125-`) em cima do commit `58434f7` (e binário compilado em `721e761`).
- **Avaliação de Tech Lead (arquitetura e estilo):**
  - A direção geral das edições é **cirúrgica e coerente com o estilo IIFE/vanilla JS do projeto**. Centralizar `_apiFetch`, `_isDefaultThemeName` e `_fetchThemeContent` em `public_new/modules/services/theme-engine.js` eliminou o split-brain entre `ThemeManager` e `ThemeEditor` e corrigiu o crash de `window.apiFetch` em `themes-admin.html`.
  - Há **um pouco de ruído de API e duplicação defensiva**: `public_new/modules/services/theme-manager.js:11-41` e `public_new/modules/components/theme-editor.js:14-37` replicam ~25–30 linhas de shims locais de fallback para `ThemeEngine`; `ThemeEngine.buildApiUrl` é exposto apenas para uma chamada em `ThemeManager.loadThemeList()` que nem usa `content`; e em `server_rust/src/api/themes.rs:91-112` `resolve_theme_file` faz leitura completa do arquivo e descarta o conteúdo antes de `get_theme` ler o mesmo arquivo de novo.
  - **Ponto mais sensível:** o caminho de **migração futura `/new/` → `/`** ainda tem brechas reais (introduzidas/mantidas no diff em `themes.rs` e `themes-admin.html`, além de problemas pré-existentes graves em `index.html` e no Ninja Sync).

---

## 2. Validações Executadas

| Validação | Comando / Método | Resultado |
| :--- | :--- | :--- |
| Compilação Rust | `cargo check` (em `server_rust/`) | **OK** (`exit 0`, 0.73 s) |
| Testes unitários Rust | `cargo test --bin server_rust` | **83 passed, 0 failed** (0.32 s) |
| Testes adversariais JS | 21 cenários via `node -` com `vm` (sem arquivos temporários no repo) | **Reproduziu todos os achados JS** (A4, A5, A6, A7, A8, B2, B3, B5, B6) e confirmou invariantes de concorrência/retrocompatibilidade |
| Processo `server_rust.exe` | Nenhuma intervenção | **Não encerrado, morto ou reiniciado** |
| Build release / Git | Nenhuma operação de build, commit ou push durante a auditoria | **Preservado** |

> Observação: o diretório `docs/` não recebeu scripts auxiliares; os testes `node -` com `vm` foram executados exclusivamente via stdin em memória.

---

## 3. Parte A — Bugs e Riscos das Alterações Atuais (`git diff`)

### 🟠 ALTO

#### A1. Bypass da Regra 3.5 de proteção do `default.yaml` em `save_theme` (quebra pós-migração + inconsistência hoje)

- **Onde:** `server_rust/src/api/themes.rs:65-72`, `server_rust/src/api/themes.rs:450-493` e teste `server_rust/src/api/themes.rs:839-868`
- **O que quebra e como reproduzir:**
  `save_theme` libera a escrita em `default.yaml` apenas checando o query param (`normalized_theme_source(query.source.as_deref()) == "public_new"`), sem checar se `public_new/themes/` existe. Porém, o novo `resolve_save_dir_from_root` faz fallback para `public/themes/` quando `public_new/` não existe (comportamento inclusive afirmado no teste `save_dir_keeps_custom_themes_in_public_and_respects_missing_public_new`).
  - **Após remover `public_new/`:** enviar `POST /api/themes/default.yaml?source=public_new` com qualquer YAML **sobrescreve `public/themes/default.yaml`** (violando a Regra 3.5), grava `data/shared/themes/default.yaml` e enfileira `enqueue_git_sync`.
  - **Hoje:** nenhum cliente do repositório chama `POST /api/themes/default.yaml?source=public_new` (o modo admin usa `POST /api/themes/default/admin-save`, e `public_new/modules/components/theme-editor.js:431` removeu `?source=` do `POST`). Se alguém acionar essa rota hoje, ela sobrescreve `public_new/themes/default.yaml` + `data/shared/themes/default.yaml` sem atualizar `public/themes/default.yaml` (o inverso de `save_default_admin`).
- **Impacto real:** qualquer requisição HTTP na rede pode sobrescrever o `default.yaml` protegido em `public/themes/` depois que `public_new/` for aposentada, além de disparar auto-sync no Git.
- **Correção cirúrgica sugerida:** em `save_theme`, bloquear sempre `is_default_theme(&filename)` com `403 FORBIDDEN` (já que edição administrativa tem rota dedicada `POST /api/themes/default/admin-save`), simplificando `resolve_save_dir_from_root` para gravar temas customizados exclusivamente em `public/themes/`.

#### A2. `public_new/themes-admin.html` mantém `<base href="/new/" />` hardcoded — quebra 100% ao ir para a raiz `/`

- **Onde:** `public_new/themes-admin.html:8`
- **O que quebra e como reproduzir:** o arquivo foi atualizado no diff (`?v=10` / `?v=1`), mas manteve `<base href="/new/" />` fixo no `<head>`. Quando `public_new/` virar `public/` e a rota `/new/` deixar de existir, abrir `/themes-admin.html` resolverá `style.css`, `js-yaml.min.js`, `theme-engine.js?v=10` e `theme-editor.js?v=1` para `/new/...` → **404 em todos os assets**.
- **Impacto real:** o editor administrativo de `default.yaml` fica completamente quebrado após a migração para `/`.
- **Correção cirúrgica sugerida:** remover `<base href="/new/" />` estático (ou injetar `./` quando o `pathname` não começa com `/new/`), já que os paths da página já são todos relativos à pasta onde o HTML vive.

#### A3. `delete_theme` não remove cópia residual em `public_new/themes/`, gerando "tema zumbi" após exclusão

- **Onde:** `server_rust/src/api/themes.rs:74-86` e `server_rust/src/api/themes.rs:532-543`
- **O que quebra e como reproduzir:**
  1. Antes deste diff, o `ThemeEditor` salvava temas customizados em `public_new/themes/<nome>.yaml` (enviava `?source=public_new` no `POST`).
  2. Com o novo `candidate_dirs`, leituras de tema customizado tentam `[public/themes, public_new/themes]`.
  3. Ao excluir `<nome>.yaml` via `DELETE /api/themes/<nome>.yaml`, `delete_theme` apaga apenas `public/themes/<nome>.yaml` (e `data/shared/themes/<nome>.yaml`), deixando `public_new/themes/<nome>.yaml` no disco.
  4. O tema some de `GET /api/themes`, mas `GET /api/themes/<nome>.yaml?source=public_new` e `GET /api/themes/active?source=public_new` voltam a retornar `200 OK` servindo o arquivo excluído.
- **Impacto real:** temas customizados antigos editados antes deste patch "ressuscitam" após exclusão quando acessados pela UI `/new/` ou Tauri.
- **Correção cirúrgica sugerida:** em `delete_theme`, se `public_new_themes_dir_if_present(&get_project_root())` retornar `Some(dir)` e `dir.join(&filename)` existir, remover também esse arquivo residual.

---

### 🟡 MÉDIO

#### A4. `ThemeEngine.fetchThemeContent('default.yaml')` rejeita a resposta válida do binário atual (`58434f7` / `721e761`)

- **Onde:** `public_new/modules/services/theme-engine.js:73-95` vs `server_rust/src/api/themes.rs:410-413`
- **O que quebra e como reproduzir (provado nos testes VM T1 e T2):**
  O binário `58434f7` (compilado em `721e761` e rodando hoje) **já** lê `public_new/themes/default.yaml` em `GET /api/themes/default.yaml?source=public_new` (desde `dde278a`), porém retorna `{ "name": "default.yaml", "content": "..." }` **sem** o campo `"source"` (que só foi adicionado agora no diff de `themes.rs`).
  - Por causa de `data.source !== 'public_new'` em `theme-engine.js:73`, toda abertura/duplicação/criação baseada em `default.yaml` contra um servidor `58434f7` lança erro:
    - **Na Web `/new/`:** loga `console.warn` espúrio e dispara um 2º GET para `/new/themes/default.yaml?t=...` (retorna o conteúdo certo, mas desperdiça uma ida ao servidor).
    - **No Tauri (`isTauriEnv = true`):** descarta o `default.yaml` atualizado vindo do servidor e cai em `fetch('themes/default.yaml?t=...')`, devolvendo o arquivo **estático empacotado no binário Tauri** (stale).
- **Impacto real:** no app desktop Tauri conectado a servidores ainda no binário `58434f7`, visualizar/duplicar `default.yaml` ou criar um novo tema usa o `default.yaml` antigo do bundle do Tauri em vez do `default.yaml` real do servidor.
- **Correção cirúrgica sugerida:** no fallback de `_fetchThemeContent` quando `_isTauri()` for `true`, tentar primeiro `_apiFetch('/new/themes/default.yaml?t=' + Date.now(), { cache: 'no-store' })` antes de cair para o bundle local `'themes/default.yaml'`. (Alternativamente, como `GET /api/themes/:name?source=public_new` já respeita `source` desde `dde278a`, manter a checagem apenas quando `data.source && data.source !== 'public_new'` ou manter o fallback remoto no Tauri.)

#### A5. `ThemeEngine.fetchThemeContent` aceita texto vazio/whitespace (quebra `createNewTheme` e `duplicateTheme` com HTTP 400)

- **Onde:** `public_new/modules/services/theme-engine.js:76-95` e `public_new/modules/services/theme-manager.js:217-220`
- **O que quebra e como reproduzir (provado nos testes VM T9 e T21):**
  - Linha 76 checa `!data.content`, mas `"   \n"` é truthy; linha 94 retorna `r.text()` sem checar `trim()`.
  - Se a API falhar (ex.: 502) e o `default.yaml` local vier vazio/só espaços, `fetchThemeContent('default.yaml')` resolve para `"   \n"`. Em `ThemeManager.createNewTheme()`, `if (!baseContent)` avalia `false` (pulando o template mínimo) e faz `POST` com `"   \n"` → servidor responde `400 Conteúdo do tema não pode ser vazio`.
- **Impacto real:** criação/duplicação de tema falha com erro HTTP 400 em vez de acionar o fallback mínimo previsto em `createNewTheme`.
- **Correção cirúrgica sugerida:** validar `typeof text === 'string' && text.trim().length > 0` tanto na resposta JSON (linha 76) quanto no `r.text()` do fallback local (linha 94), lançando erro se vazio.

#### A6. `visibilitychange` não retenta sincronizar com o servidor após fallback local no boot

- **Onde:** `public_new/modules/services/theme-engine.js:784` e `public_new/modules/services/theme-engine.js:806-810` (introduzido em `58434f7` e mantido no diff)
- **O que quebra e como reproduzir (provado no teste VM T3):**
  1. Cliente (especialmente Tauri ou navegador com `default.yaml` acessível) abre enquanto a API está offline/502.
  2. `ensureLoaded()` falha `/api/themes/active`, aplica `default.yaml` local e marca `_loaded = true`, `_loadedFromServer = false`.
  3. Servidor sobe; usuário retorna à aba/janela (`visibilitychange` → `'visible'`).
  4. Como `ThemeEngine.isLoaded()` retorna `_loaded` (`true`), a condição `!ThemeEngine.isLoaded()` é `false` e **`ensureLoaded()` nunca é chamado** — o tema customizado ativo do servidor não é recuperado (diferente de `online`, que chama `ThemeEngine.ensureLoaded()` diretamente).
- **Impacto real:** após boot com fallback local, voltar o foco para a aba/janela não recupera o tema real do servidor.
- **Correção cirúrgica sugerida:** em `public_new/modules/services/theme-engine.js:807`, remover `&& !ThemeEngine.isLoaded()` — chamar `ThemeEngine.ensureLoaded()` direto quando `document.visibilityState === 'visible'` (ele já faz short-circuit O(1) via `if (!force && _loadedFromServer)`).

#### A7. `res.json()` sem `.catch()` em fluxos de erro de `ThemeManager` e `ThemeEditor` (HTTP 502 HTML gera `SyntaxError`)

- **Onde:** `public_new/modules/services/theme-manager.js:228`, `281`, `312` e `public_new/modules/components/theme-editor.js:438`
- **O que quebra e como reproduzir (provado no teste VM T11):**
  Ao contrário de `adminRes.json().catch(() => ({}))` em `public_new/modules/components/theme-editor.js:415`, esses 4 pontos fazem `await res.json()` puro quando `!res.ok`. Se um proxy (Tailscale/Nginx) devolver `502 Bad Gateway` em HTML, o alerta exibido ao usuário vira:
  `Erro de sintaxe/salvamento do YAML: Unexpected token '<', "<html>502 "... is not valid JSON` — induzindo o operador a achar que corrompeu o YAML.
- **Impacto real:** mensagem enganosa em falhas de rede/proxy durante criação, duplicação, edição e exclusão de temas.
- **Correção cirúrgica sugerida:** usar `await res.json().catch(function () { return {}; })` nos 4 pontos (e incluir `res.status` no fallback de mensagem de erro).

---

### 🔵 BAIXO

#### A8. Race de borda entre `ensureLoaded({ force: true })` enfileirado e `ThemeEngine.apply()` posterior

- **Onde:** `public_new/modules/services/theme-engine.js:686-707`
- **O que quebra e como reproduzir (provado no teste VM T7b):**
  Se `p1 = ensureLoaded()` está em voo, `p2 = ensureLoaded({ force: true })` entra na fila (`_queuedPromise`) e, **antes de `p1` resolver**, o usuário edita algo no `ThemeEditor` chamando `ThemeEngine.apply(liveYaml)`, quando `p1` termina o callback de `_queuedPromise` dispara `_ensureLoaded({ force: true })` capturando `startSeq` **já incrementado** — sobrescrevendo o live preview que aconteceu *depois* da chamada `p2`.
- **Impacto real:** baixa probabilidade prática (exige `applyTheme` + edição manual dentro da janela de 1 RTT), mas quebra a invariante temporal de `_applySeq`.
- **Correção cirúrgica sugerida:** guardar `var queuedSeq = _applySeq;` ao enfileirar e, no `.then` de `_queuedPromise`, abortar o retry se `_applySeq !== queuedSeq`.

#### A9. Leitura dupla do arquivo em disco + dead branch em `get_theme()`

- **Onde:** `server_rust/src/api/themes.rs:91-119` e `server_rust/src/api/themes.rs:399-421`
- **O que quebra e como reproduzir:** `resolve_theme_file` chama `read_non_empty(path)` (que faz `fs::read_to_string` do YAML inteiro e descarta a `String`) só para devolver `PathBuf`; logo depois, `get_theme` chama `fs::read_to_string(&file_path)` novamente (double I/O + janela TOCTOU, e o `Err(e)` da linha 415 vira quase código morto porque erros de UTF-8/leitura já retornaram `None` → `404` em `read_non_empty`).
- **Impacto real:** I/O redundante em disco e branch de erro praticamente inalcançável.
- **Correção cirúrgica sugerida:** usar `read_theme_from_dirs(&filename, &primary_dir, &fallback_dir)` diretamente em `get_theme` e remover `resolve_theme_file`.

#### A10. Higienização menor (cache-busting, `no-store`, superfície pública e CRLF/LF)

- **Onde:**
  - `public_new/tests.html:616` (`theme-manager.js` sem `?v=1`)
  - `public_new/themes-admin.html:74` (`confirm-modal.js` sem `?v=2`)
  - `public_new/modules/services/theme-manager.js:364` (`_apiFetch('/api/themes/compare')` sem `{ cache: 'no-store' }`)
  - `public_new/modules/services/theme-manager.js:63` (`loadThemeList()` passa `_buildApiUrl('/api/themes/active')` mesmo ignorando `activeData.content`)
  - `public_new/themes-admin.html` (arquivo em `LF`, 88 linhas, enquanto o restante do repo usa `CRLF`)
- **O que quebra e como reproduzir:** caches antigos podem servir `theme-manager.js`/`confirm-modal.js` desatualizados em `tests.html`/`themes-admin.html`; `/api/themes/compare` é o único `GET` de temas sem `no-store`; `ThemeEngine.buildApiUrl` só é exportado por causa da chamada em `loadThemeList()`; `LF` em `themes-admin.html` gera aviso de conversão no `git diff`.
- **Impacto real:** baixo — risco pontual de cache stale e ruído de manutenção/API.
- **Correção cirúrgica sugerida:** alinhar query strings `?v=`, adicionar `{ cache: 'no-store' }` em `/api/themes/compare`, remover `_buildApiUrl` da chamada em `loadThemeList()` (e da API pública se ficar sem uso externo) e normalizar `themes-admin.html` para `CRLF`.

#### A11. Cobertura de testes unitários em `themes.rs` restrita a helpers de caminho

- **Onde:** `server_rust/src/api/themes.rs:698-905`
- **O que quebra e como reproduzir:** os 10 testes exercitam apenas funções puras de resolução de diretório/arquivo. Não há testes cobrindo `save_theme` (Regra 3.5), `delete_theme` (limpeza + reset de `active_theme`), `save_default_admin`, `sanitize_filename` (path traversal Windows) nem os payloads JSON de `get_theme`/`get_active_theme`.
- **Impacto real:** regressões nos handlers HTTP (como A1, A3 e B1) não são detectadas por `cargo test`.
- **Correção cirúrgica sugerida:** adicionar testes unitários cobrindo `sanitize_filename` (inclusive prefixos Windows `C:`), bloqueio da Regra 3.5 em `save_theme`, limpeza residual em `delete_theme`, reset de `active_theme` normalizado e contratos JSON de `get_theme`/`get_active_theme`.

---

## 4. Parte B — Problemas Pré-Existentes Relevantes (Fora do `git diff`)

> Estes itens já existiam antes das alterações atuais, mas impactam diretamente os cenários de segurança, Tauri, Ninja Sync e migração `/new/` → `/` validados nesta auditoria.

### 🔴 CRÍTICO

#### B1. Path traversal no Windows em `sanitize_filename` via prefixo de drive (`C:evil.yaml` / `D:secret.yaml`)

- **Onde:** `server_rust/src/api/themes.rs:202-212`
- **O que quebra e como reproduzir:**
  `sanitize_filename` só rejeita vazio, `..`, `/` e `\`. No Windows, pela semântica oficial de `std::path::PathBuf::push` / `Path::join`, qualquer componente com prefixo de drive sem raiz (ex.: `"C:evil.yaml"` ou `"C:default.yaml"`) **substitui integralmente o `PathBuf` base**, escapando de `public/themes/` para o CWD do processo no drive informado.
  - Além disso, `is_default_theme("C:default.yaml")` retorna `false`, permitindo escrita/leitura/exclusão fora da pasta de temas via `GET`/`POST`/`DELETE /api/themes/C:algo.yaml`.
  - Casos menores adicionais: entrada `"."` vira `"..yaml"` (passa na checagem de `..` antes do `.push_str(".yaml")`), e `.YAML` maiúsculo vira `.YAML.yaml`.
- **Impacto real:** escape arbitrário de diretório no Windows (leitura, escrita e deleção de `.yaml`/`.yml` fora de `public/themes/`).
- **Correção cirúrgica sugerida:** rejeitar qualquer nome contendo `:`, caracteres de controle, começando com `.` ou cujo `FsPath::new(&filename).components()` não seja estritamente `[Component::Normal(_)]`, e usar checagem case-insensitive para `.yaml`/`.yml`.

#### B2. `public_new/index.html` quebra na raiz `/` em LAN/Tailscale (injeta `<base href="/new/" />`)

- **Onde:** `public_new/index.html:25-44` e `public_new/tests.html:8`
- **O que quebra e como reproduzir (provado no teste VM T12):**
  O bootstrap de `<base>` define `isLocal` apenas para `tauri:`, `asset:`, `file:`, `tauri.localhost` ou `host === 'localhost'`. Quando `public_new/` virar `public/` e um celular/tablet acessar `http://192.168.1.50:4000/` ou `https://pcmaria.ts.net/`, `isLocal` será `false` e o script injetará `<base href="/new/" />`, quebrando **100% dos CSS/JS/imagens com 404**. (`tests.html:8` também mantém `<base href="/new/" />` estático.)
- **Impacto real:** bloqueador total da migração futura de `/new/` para `/` fora de `localhost`.
- **Correção cirúrgica sugerida:** definir `var isNewRoute = pathname === '/new' || pathname.indexOf('/new/') === 0; var baseHref = isNewRoute ? '/new/' : './';` (mesma lógica que o `ThemeEngine` já usa em `_isProvisionalNewRoute`), e remover o `<base href="/new/" />` fixo de `tests.html`.

---

### 🟠 ALTO

#### B3. No Tauri, trocar de mesa (Host A → Host B) mantém o tema do Host A preso

- **Onde:** `public_new/modules/services/socket.js:134-136` e `public_new/modules/services/theme-engine.js:680-682`
- **O que quebra e como reproduzir (provado no teste VM T4):**
  No boot do Tauri, `DOMContentLoaded` carrega o tema do Host A (`_loadedFromServer = true`). Quando o usuário escolhe o Host B no Connection Manager e o socket conecta, `socket.on('connect')` chama `ThemeEngine.ensureLoaded()` **sem `{ force: true }`**, que retorna imediatamente sem buscar o tema do Host B.
- **Impacto real:** operador multi-mesa no app Tauri vê o tema da mesa anterior ao alternar de console.
- **Correção cirúrgica sugerida:** no `ThemeEngine`, rastrear `_loadedApiBase` (via `ConnectionService.getHttpBase()` no Tauri) e tratar mudança de base como invalidação de `_loadedFromServer` (ou chamar `ThemeEngine.ensureLoaded({ force: true })` em `ConnectionService.connectToHost`).

#### B4. `ninja_sync_themes: true` + `data/shared/themes/default.yaml` obsoleto (27 KB de 09/09/2026) sobrescreve `public/themes/default.yaml` no download

- **Onde:** `server_rust/src/api/themes.rs:220-255`, `server_rust/src/api/themes.rs:573-696`, `data/shared/themes/default.yaml` e `config.json:52`
- **O que quebra e como reproduzir:**
  No disco hoje existem 3 `default.yaml` divergentes: `public_new/themes/default.yaml` (14,3 KB / 401 linhas, com `sidebar`, `sidebar_handheld`, `splash`, `channel_setup`, `overlay_info`), `public/themes/default.yaml` (12,7 KB / 366 linhas, sem `sidebar`/`sidebar_handheld`/`splash`) e `data/shared/themes/default.yaml` (27,3 KB / 489 linhas de 09/09/2026, sem `channel_setup`/`sidebar`/`sidebar_handheld`/`splash`/`overlay_info`).
  - `compare_themes()` inclui `default.yaml`, acusando conflito permanente; e `set_sync_direction("download")` copia `data/shared/themes/default.yaml` por cima de `public/themes/default.yaml` sem respeitar a Regra 3.5.
  - **Após migrar `/new/` → `/`**, clicar em "BAIXAR DA NUVEM" apagará as seções da UI nova do único `default.yaml` do sistema. Além disso, `save_default_admin` não atualiza `data/shared/themes/default.yaml`.
- **Impacto real:** corrupção silenciosa do `default.yaml` ao usar "Baixar da nuvem" no Ninja Sync após a migração.
- **Correção cirúrgica sugerida:** ignorar `is_default_theme(name)` em `sync_themes_if_enabled`, `compare_themes` e `set_sync_direction` (sincronizar apenas temas customizados de usuário).

---

### 🟡 MÉDIO

#### B5. Excluir o tema ativo não reaplica `default.yaml` ao vivo na interface

- **Onde:** `public_new/modules/services/theme-manager.js:293-322` e `server_rust/src/api/themes.rs:558-563`
- **O que quebra e como reproduzir (provado no teste VM T18):**
  Ao excluir o tema ativo, o backend reseta `config.active_theme = "default.yaml"`, e o `ThemeManager` atualiza o badge `★ ATIVO` na lista, mas **não chama `ThemeEngine.ensureLoaded({ force: true })`**. A UI segue pintada com as variáveis CSS do tema deletado até o usuário recarregar a página. (No backend, linha 558 também falha em resetar se `config.active_theme` estivesse salvo sem `.yaml` enquanto `name` veio com `.yaml`.)
- **Impacto real:** estado visual divergente do tema ativo real após exclusão do tema em uso.
- **Correção cirúrgica sugerida:** se o tema excluído era o `_activeTheme`, chamar `await ThemeEngine.ensureLoaded({ force: true })` após o `DELETE`, e no Rust comparar `sanitize_filename(&config.active_theme).as_deref() == Some(filename.as_str())`.

#### B6. `HostManager._load()` ainda injeta porta `:4000` em Tailscale HTTPS (porta 443 implícita)

- **Onde:** `public_new/modules/services/host_manager.js:66` e `public_new/modules/services/host_manager.js:179-180`
- **O que quebra e como reproduzir (provado no teste VM T8):** em `https://pcmaria.tail1234.ts.net/new/` (`location.port === ""`), `ConnectionService.resolveApiUrl('/api/themes/active')` gera `https://pcmaria.tail1234.ts.net:4000/api/themes/active` (porta 4000 é HTTP, não HTTPS). O diff atual **desviou corretamente desse problema** nos módulos de tema usando `fetch` relativo na Web (`_apiFetch`), mas outros módulos que usam `window.apiFetch` no browser continuam expostos a isso.
- **Impacto real:** falhas de requisições REST via `window.apiFetch` em acessos Tailscale HTTPS sem porta explícita na URL.
- **Correção cirúrgica sugerida:** em `HostManager`, preservar porta implícita (`null`/vazia) quando `isLocalOrigin` não tiver `location.port` em HTTPS/HTTP padrão, omitindo `:porta` na montagem da URL base quando não houver porta explícita.

---

## 5. 🟢 O que passou sólido na auditoria

- **Compilação e testes Rust:** `cargo check` limpo (`exit 0`) e `cargo test --bin server_rust` com **83/83** testes passando.
- **Zero pasta fantasma `public_new/`:** `public_new_themes_dir_if_present`, `resolve_read_dirs_from_root`, `resolve_save_dir_from_root` e `save_default_admin` nunca recriam `public_new/themes/` quando ela não existe, caindo limpo para `public/themes/`.
- **Fim do split-brain entre `ThemeManager` e `ThemeEditor`:** temas customizados agora são lidos e salvos consistentemente em `public/themes/`, e `candidate_dirs` prioriza `public/themes/` sobre cópias obsoletas em `public_new/themes/`.
- **`themes-admin.html` sem `connection_service.js`/`globals.js`:** crash pré-existente de `window.apiFetch is not a function` foi eliminado via `_apiFetch`.
- **Tailscale HTTPS e Multi-Host no browser (nos módulos de tema):** `ThemeEngine._apiFetch` só usa `window.apiFetch` no Tauri; na Web faz `fetch` relativo na origem atual (evitando `:4000` em HTTPS 443 e evitando vazar chamadas ao selecionar outro host no Connection Manager sem navegar — provado nos testes VM T8 e T8b).
- **Retrocompatibilidade do `ensureLoaded()` com binários `< 58434f7`:** tanto no boot quanto na troca de tema customizado → `default.yaml` (`serverConfirmedDefault`), o fallback para `/new/themes/default.yaml` funciona e atualiza `_loadedFromServer = true` (provado no teste VM T15).
- **State machine e concorrência principal do `ThemeEngine`:**
  - Encadeamento de `ensureLoaded()` + `ensureLoaded({ force: true })` (inclusive 3 chamadas concorrentes e 3 estágios encadeados) espera o fetch mais novo resolver antes de liberar a promise (testes VM T5, T13 e T14).
  - Falha transitória 500 em `force: true` retorna `false`, **não** sobrescreve o tema atual com `default.yaml` e limpa `_loadedFromServer` permitindo retry no próximo `ensureLoaded()` (teste VM T6).
  - Live preview (`ThemeEngine.apply()`) protege contra sobrescrita por fetch em voo e por retry non-force enfileirado (teste VM T7).
  - HTTP 502 HTML na API + HTTP 200 HTML no fallback local são rejeitados sem corromper o estado `_loaded` (teste VM T10).
  - Chamada de `fetch` em `'use strict'` não usa mais referência solta (`var fetchFn = ...; fetchFn(...)`) e está protegida por `Promise.resolve().then(...)`.
- **Rota futura `/` nos módulos JS de tema e Tauri pós-migração:** na Web em `/`, `ThemeEngine.getSource()` retorna `'public'`, não envia `?source=public_new` e usa `'themes/default.yaml'`; no Tauri contra servidor sem `public_new/`, o servidor ecoa `"source": "public_new"` lendo `public/themes/default.yaml` (testes VM T16 e T17).
- **Cache HTTP em `main.rs`:** `no_cache_static_mw` cobre `/` e `/new` para `.html`, `.css`, `.yaml`, `.yml`, `/` e `""`.
