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

---

## 6. Resumo Simplificado (linguagem acessível)

> Explicação direta de cada achado, pensada para quem não programa em Rust e programa pouco em JavaScript. Marque cada checkbox conforme os itens forem corrigidos e validados.

### Parte A — Problemas das alterações novas (ainda não commitadas)

- [x] **A1 (Alto) — Uma brecha deixa sobrescrever o `default.yaml` protegido (no servidor):**
  Hoje o servidor tem uma regra: ninguém pode editar o `default.yaml` comum, só pela página especial de admin. Só que ainda existe uma "portinha lateral" antiga que diz *"se o pedido vier marcado como vindo da UI nova, pode gravar por cima do `default.yaml`"*. Hoje ninguém nem usa mais essa portinha, mas **quando a pasta `public_new/` for apagada no futuro**, ela vai redirecionar a gravação direto pro `default.yaml` principal em `public/` e ainda mandar pra nuvem no Git.
  **Correção:** fechar essa portinha de vez no servidor. Alterar `default.yaml` só pela rota própria do admin.

- [ ] **A2 (Alto) — A página `themes-admin.html` está presa no endereço `/new/`:**
  Lá no topo desse arquivo existe uma etiqueta dizendo pro navegador: *"busque todos os arquivos de estilo e código dentro da pasta `/new/`"*. Hoje funciona porque a UI nova está em `/new/`. No dia em que ela virar a tela principal na raiz `/` e `/new/` sumir, essa página de admin vai abrir toda quebrada (não vai achar nada).
  **Correção:** tirar esse endereço `/new/` fixo da página de admin, deixando ela buscar os arquivos na própria pasta onde estiver.

- [x] **A3 (Alto) — Tema excluído que "volta dos mortos" (no servidor):**
  Antes dessas alterações, editar um tema pelo editor da UI nova acabava criando uma cópia escondida em `public_new/themes/`. As mudanças novas corrigiram isso pros temas novos, **mas** o botão de excluir só apaga o arquivo de `public/themes/` (e da nuvem). Se existir uma cópia antiga em `public_new/themes/`, o tema some da lista, mas ainda volta a ser entregue pelo servidor se alguém pedir esse nome.
  **Correção:** ao excluir um tema, o servidor também checar `public_new/themes/` (enquanto essa pasta existir) e apagar qualquer resto lá dentro.

- [x] **A4 (Médio) — O código novo "desconfia" do servidor que está rodando hoje:**
  O `server_rust.exe` compilado atualmente já devolve o `default.yaml` certo da UI nova, só que ainda não coloca um "carimbo" dizendo de qual pasta veio. O código novo da tela passou a exigir esse carimbo:
  - No **navegador** (`/new/`), gera aviso amarelo e busca o arquivo uma segunda vez por outro caminho (no fim funciona).
  - No **app desktop (Tauri)**, descarta o `default.yaml` atualizado do servidor e usa a cópia antiga congelada dentro do instalador do app.
  **Correção:** no app desktop, se precisar recorrer ao plano B, tentar baixar o arquivo do próprio servidor antes de apelar pra cópia congelada dentro do app.

- [ ] **A5 (Médio) — Se o `default.yaml` vier em branco (só espaços), criar/duplicar tema dá erro:**
  Ao clicar em "Novo Tema", a tela pega o `default.yaml` como modelo; se falhar, ela usa um modelinho reserva simples. Só que se o arquivo vier só com espaços em branco, o sistema acha que "veio conteúdo", pula o modelo reserva e tenta salvar um tema vazio — aí o servidor rejeita com erro 400.
  **Correção:** conferir se realmente existe texto útil (não só espaços/quebras de linha) antes de aceitar o conteúdo.

- [ ] **A6 (Médio) — Voltar pra aba ou janela do app não tenta recuperar o tema do servidor:**
  Se o app abrir antes do servidor ligar, ele aplica o tema padrão local como quebra-galho. Depois, quando o servidor sobe e você volta pra janela do app, hoje ele pensa *"ah, já tenho algum tema na tela, então tá bom"* e não busca o tema real do servidor.
  **Correção:** tirar essa trava ao voltar pra aba/janela — deixar o motor de temas decidir sozinho se já carregou do servidor ou se ainda está no quebra-galho local.

- [ ] **A7 (Médio) — Mensagem de erro confusa quando a rede/Tailscale engasga (erro 502):**
  Se a conexão cair bem na hora de criar, duplicar, salvar ou apagar um tema, às vezes volta uma página HTML de erro (`502 Bad Gateway`) em vez de uma resposta normal. Em 4 lugares da tela, o código tenta ler esse HTML como dados normais e mostra um erro feio cheio de `<`, dizendo até *"Erro de sintaxe do YAML"* quando o problema foi só rede.
  **Correção:** proteger a leitura desses erros (como já é feito no salvamento do modo admin) pra mostrar uma mensagem limpa de erro de servidor/conexão.

- [ ] **A8 (Baixo) — Disputa bem rara ao editar cor ao vivo enquanto outro recarregamento está na fila:**
  Se dois pedidos de recarregar tema acontecerem juntos e, bem nesse meio segundo, você mexer numa cor no editor ao vivo, o segundo pedido da fila pode terminar depois e sobrescrever a cor testada.
  **Correção:** guardar o "número da vez" quando um pedido entra na fila e ignorar se você mexeu numa cor depois dele.

- [ ] **A9 (Baixo) — Servidor lê o mesmo arquivo de tema duas vezes seguidas:**
  Quando a tela pede um tema, o servidor abre o arquivo inteiro só pra ver se não está vazio, descarta o que leu e logo depois abre o mesmo arquivo de novo pra enviar.
  **Correção:** simplificar pra ler o arquivo uma vez só.

- [ ] **A10 (Baixo) — Pequenos ajustes de cache e limpeza:**
  Duas páginas secundárias (`tests.html` e `themes-admin.html`) ficaram sem `?v=` em um script cada; `/api/themes/compare` é a única consulta de tema sem aviso de "não use cache"; uma função foi exposta sem necessidade real por causa de `loadThemeList()`; e `themes-admin.html` ficou com quebra de linha Linux/Mac em vez de Windows (gera aviso no Git).
  **Correção:** alinhar `?v=`, adicionar `no-store` em `/compare`, enxugar o uso de `buildApiUrl` e normalizar `themes-admin.html` para `CRLF`.

- [ ] **A11 (Baixo) — Testes automáticos do servidor ainda não testam as partes mais perigosas:**
  Os 10 testes novos só conferem "qual pasta o servidor escolhe", sem testar bloqueio do `default.yaml`, limpeza ao excluir ou nomes maliciosos.
  **Correção:** adicionar testes automáticos pros comportamentos críticos do servidor.

### Parte B — Problemas que já existiam antes

- [x] **B1 (Crítico) — Brecha de segurança no nome do tema no Windows (no servidor):**
  O servidor bloqueia nomes com `..`, `/` ou `\`, mas no Windows existe um truque: um nome começando com letra de disco, tipo `C:arquivo.yaml`, faz o Windows ignorar a pasta de temas e ir direto pra pasta onde o programa está rodando. Isso deixa ler, gravar ou apagar arquivos `.yaml` fora da pasta de temas — e até driblar a trava do `default.yaml`.
  **Correção:** proibir dois-pontos (`:`), nomes começando com ponto e qualquer coisa que não seja um nome de arquivo simples.

- [ ] **B2 (Crítico) — A tela principal nova (`public_new/index.html`) vai quebrar no celular/tablet quando sair de `/new/` pra `/`:**
  No início do `index.html` novo, a regra diz: *"se não for `localhost` (ou app Tauri), busque tudo dentro de `/new/`"*. Quando a UI nova virar a principal na raiz `/`, qualquer celular/tablet no IP da rede (`192.168.x.x:4000/`) ou no Tailscale vai buscar tudo em `/new/` e **nada vai carregar** (`tests.html` também tem `/new/` fixo).
  **Correção:** só usar `/new/` quando o endereço aberto realmente começar com `/new/`; caso contrário, carregar da própria raiz.

- [ ] **B3 (Alto) — No app desktop (Tauri), trocar de mesa mantém o tema da mesa antiga:**
  Ao abrir na Mesa A (Tema A) e depois trocar pra Mesa B (Tema B), o motor de temas acha que "já carregou um tema do servidor antes" e não busca o tema da Mesa B.
  **Correção:** guardar qual endereço de servidor carregou o último tema; se o endereço mudar, buscar o tema novo.

- [x] **B4 (Alto) — O Ninja Sync tem um `default.yaml` velho na nuvem que pode esmagar o `default.yaml` novo:**
  O arquivo `data/shared/themes/default.yaml` é de setembro e não tem as seções mais novas da interface. Como o Ninja Sync inclui o `default.yaml` na sincronização, clicar em "Baixar da nuvem para o local" pode sobrescrever o `default.yaml` local com esse arquivo velho — destruindo o visual da UI após migrar `/new/` → `/`.
  **Correção:** fazer o Ninja Sync ignorar o `default.yaml` (sincronizar apenas temas customizados criados pelo usuário).

- [ ] **B5 (Médio) — Excluir o tema que está em uso não muda o visual da tela na hora:**
  O servidor volta o tema ativo pro `default.yaml`, mas a tela continua pintada com o tema apagado até você recarregar a página manualmente.
  **Correção:** se o tema excluído era o ativo, mandar o motor de temas recarregar o `default.yaml` na hora (e no servidor normalizar `.yaml` ao comparar).

- [ ] **B6 (Médio) — Tailscale HTTPS (sem `:4000`) ainda confunde outras partes do sistema:**
  Quando o acesso é via `https://pcmaria...` (porta padrão 443 implícita), o `host_manager.js` inventa `:4000` no final, quebrando requisições. Nos módulos de tema isso já foi contornado, mas outros módulos que usam `window.apiFetch` no navegador ainda ficam expostos.
  **Correção:** não adicionar `:4000` quando a URL atual vier sem porta explícita.

### O que já está muito bom

- Compila limpo (`cargo check`) e todos os **83/83** testes do servidor passam.
- Se `public_new/` sumir no futuro, o servidor não recria pasta fantasma e usa `public/themes/` normalmente.
- Acabou a briga antiga entre `ThemeManager` e `ThemeEditor` (ambos agora falam com `public/themes/`).
- `themes-admin.html` não quebra mais ao abrir por falta de `window.apiFetch`.
- Módulos de tema já funcionam no Tailscale HTTPS e em multi-host no navegador sem vazar pro host errado.
- Retrocompatibilidade do `ensureLoaded()` com servidores anteriores a `58434f7` funciona sem quebrar a tela.
- Fila de pedidos simultâneos, falha 500 transitória e live preview no editor passaram sólidos nos testes de estresse.

---

## 7. Plano de Implementação em Etapas

> Execução controlada **uma etapa por vez**, somente após autorização explícita do usuário. Nenhuma etapa deve matar/reiniciar o `server_rust.exe` ou rodar `cargo build --release` sem pedido explícito.

### Etapa 1 — Críticos para fazer push sem quebrar nada

Objetivo: eliminar riscos de segurança, perda/corrupção do `default.yaml`, temas zumbis e a incompatibilidade imediata do app Tauri com o `server_rust.exe` que já está rodando hoje.

- [x] **B1** (`server_rust/src/api/themes.rs`) — Blindar `sanitize_filename` contra prefixo de drive no Windows (`C:...`), `:`, caracteres de controle, nomes começando com `.` e extensão `.YAML`/`.YML` case-insensitive.
- [x] **A1** (`server_rust/src/api/themes.rs`) — Bloquear sempre `is_default_theme(&filename)` com `403 FORBIDDEN` em `save_theme` e manter `resolve_save_dir_from_root` apontando apenas para `public/themes/`.
- [x] **A3** (`server_rust/src/api/themes.rs`) — Em `delete_theme`, remover também a cópia residual em `public_new/themes/` (se a pasta existir).
- [x] **B4** (`server_rust/src/api/themes.rs`) — Excluir `is_default_theme(name)` de `sync_themes_if_enabled`, `compare_themes` e `set_sync_direction` para nunca sobrescrever o `default.yaml` do sistema com o arquivo antigo de `data/shared/themes/`.
- [x] **A4** (`public_new/modules/services/theme-engine.js`) — No fallback de `_fetchThemeContent` quando `_isTauri()` for `true`, tentar `_apiFetch('/new/themes/default.yaml?t=' + Date.now(), { cache: 'no-store' })` antes do bundle local `'themes/default.yaml'`, garantindo compatibilidade com o binário `58434f7`/`721e761`.
- [x] **Verificação da Etapa 1:** `cargo check`, `cargo test --bin server_rust` (incluindo testes diretos de `sanitize_filename`, Regra 3.5, `delete_theme` residual e exclusão de `default.yaml` no sync) + testes adversariais `node -` com `vm` para o fluxo Tauri/Web de `fetchThemeContent('default.yaml')`.

> **Nota sobre migração futura:** `A2` e `B2` (remoção de `/new/` hardcoded em `themes-admin.html`, `index.html` e `tests.html`) não quebram nada *enquanto `/new/` existir*, por isso estão na Etapa 2. Se quiser já deixar o projeto 100% pronto pra virar raiz `/` antes mesmo do push, eles são edições de poucas linhas e podem ser antecipados.

### Etapa 2 — Importantes, mas que não quebram o uso imediato

Objetivo: deixar o sistema pronto para a migração futura `/new/` → `/`, mais resiliente a quedas de rede/proxy e sem pequenos bugs de UX no dia a dia.

- [ ] **A2** (`public_new/themes-admin.html`) — Remover `<base href="/new/" />` hardcoded (ou usar `./` quando fora de `/new/`).
- [ ] **B2** (`public_new/index.html`, `public_new/tests.html`) — Trocar regra de `baseHref` no `index.html` para depender da rota atual (`/new/` vs `./`) e remover `<base href="/new/" />` fixo de `tests.html`.
- [ ] **A5** (`public_new/modules/services/theme-engine.js`) — Rejeitar texto vazio/whitespace (`trim().length === 0`) em `fetchThemeContent` tanto na resposta JSON quanto no fallback local `r.text()`.
- [ ] **A6** (`public_new/modules/services/theme-engine.js`) — Remover `&& !ThemeEngine.isLoaded()` do listener `visibilitychange` para retentar sincronizar com o servidor após fallback local no boot.
- [ ] **A7** (`public_new/modules/services/theme-manager.js`, `public_new/modules/components/theme-editor.js`) — Proteger os 4 `res.json()` de erro com `.catch(function () { return {}; })` e fallback de mensagem contendo `res.status`.
- [ ] **B3** (`public_new/modules/services/theme-engine.js`) — Invalidar `_loadedFromServer` no Tauri quando a base HTTP do host ativo mudar (Host A → Host B).
- [ ] **B5** (`public_new/modules/services/theme-manager.js`, `server_rust/src/api/themes.rs`) — Chamar `ThemeEngine.ensureLoaded({ force: true })` ao excluir o tema ativo e normalizar `config.active_theme` com `sanitize_filename` no reset do backend.
- [ ] **B6** (`public_new/modules/services/host_manager.js`) — Preservar porta implícita quando `location.port` vier vazio em origem HTTP/HTTPS padrão (Tailscale HTTPS 443), evitando injetar `:4000`.
- [ ] **Verificação da Etapa 2:** testes adversariais `node -` com `vm` cobrindo T3 (visibilitychange), T4 (troca de host no Tauri), T8 (Tailscale HTTPS 443 em `HostManager`/`ConnectionService`), T9/T21 (whitespace), T11 (502 HTML), T12 (rota futura `/` em IP LAN) e T18 (exclusão do tema ativo) + `cargo check` e `cargo test --bin server_rust`.

### Etapa 3 — Outros (polish, limpeza, performance menor e cobertura extra)

Objetivo: eliminar dívida técnica menor, evitar leituras duplicadas e ampliar a rede de proteção dos testes.

- [ ] **A8** (`public_new/modules/services/theme-engine.js`) — Capturar `queuedSeq = _applySeq` ao enfileirar em `_ensureLoaded` e abortar o retry se `_applySeq !== queuedSeq`.
- [ ] **A9** (`server_rust/src/api/themes.rs`) — Usar `read_theme_from_dirs` diretamente em `get_theme()` e remover `resolve_theme_file` para eliminar leitura dupla em disco.
- [ ] **A10** (`public_new/tests.html`, `public_new/themes-admin.html`, `public_new/modules/services/theme-manager.js`, `public_new/modules/services/theme-engine.js`) — Adicionar `?v=` nos scripts pendentes (`theme-manager.js?v=1` em `tests.html`, `confirm-modal.js?v=2` em `themes-admin.html`), `{ cache: 'no-store' }` em `/api/themes/compare`, remover `_buildApiUrl` desnecessário em `loadThemeList()` (e da API pública se sem uso) e normalizar `themes-admin.html` para `CRLF`.
- [ ] **A11** (`server_rust/src/api/themes.rs`) — Completar cobertura unitária restante dos handlers HTTP (`save_default_admin`, payloads JSON de `get_theme`/`get_active_theme`, casos de borda de nomes e caminhos).
- [ ] **O1 (Opcional / UX)** (`public_new/themes-admin.html`, `public_new/modules/components/theme-editor.js`) — **Apenas dentro de `themes-admin.html`**, trocar o botão `CANCELAR` por `SAIR DO EDITOR`; ao clicar, se houver alterações não salvas, exibir aviso de confirmação (via `ConfirmModal`) e, se confirmado, voltar para a home do app (`./` quando em `/` ou `/new/` enquanto estiver na rota provisória). No app normal (`index.html`), manter o comportamento atual (apenas fechar o modal / voltar uma tela).
- [x] **O2 (Descoberto no teste ao vivo)** (`public_new/modules/components/theme-editor.js`) — Corrigido: `_parseYamlWithComments` e `_dumpYamlPreservingComments` agora preservam cabeçalho (`# ENDOFHEADER`/`# ENDOFDESCRIPTION`), blocos de comentários/linhas em branco de cada seção e quebra de linha original (`CRLF`/`LF`); `default.yaml` restaurado em `public/` e `public_new/`.
- [ ] **Verificação da Etapa 3:** `cargo check`, `cargo test --bin server_rust`, teste adversarial T7b no `node -` com `vm` e checagem de finais de linha/`git diff --check`.

