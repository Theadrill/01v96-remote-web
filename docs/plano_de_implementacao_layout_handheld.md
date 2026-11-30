# Plano de Implementação — Layout Handheld (Sidebar Legível em Steam Deck / ROG Ally / Legion Go)

> **Guia de Início Rápido para Nova Sessão de Agente**
> Este documento é 100% autocontido. Se o usuário disser apenas *"implemente o plano `docs/plano_de_implementacao_layout_handheld.md`"*, siga todas as regras, medições reais e etapas abaixo na ordem definida — começando obrigatoriamente pelo **Passo 1 (Review de `!important`)**.

---

## 1. Contexto Completo e Problema

### O Problema
O projeto `01v96-remote-web` possui três modos de uso na interface moderna (`public_new/`):
1. **Desktop (`body.layout-desktop`):** usado no PC — **está bom, NÃO alterar**.
2. **Mobile normal / compacto (`body:not(.layout-desktop)`):** usado em celulares (incluindo iPhone SE3) — **está muito bom, NÃO alterar**.
3. **Modo Músico (`.sidebar-musician` e `public/`):** usado pelos músicos no palco — **NÃO alterar**.
4. **Handhelds (Steam Deck, ASUS ROG Ally, Lenovo Legion Go, Nintendo Switch, etc.):** hoje caem no mesmo grupo CSS do celular deitado (`body:not(.layout-desktop):not(.is-portrait)`), o que deixa os nomes dos botões da sidebar muito pequenos e difíceis de ler numa tela de 7"–8.8" em `1280×800` / `1280×720`.

### Decisões já fechadas com o usuário
- **Escopo exclusivo:** `public_new/` (frontend moderno). **NÃO tocar em `public/`** e **NÃO tocar no backend `server_rust/`** (esta tarefa é 100% estática: CSS, JS e tema YAML).
- **Altura dos botões `.dock-btn`:** **manter em `42px`** nesta primeira versão (o usuário quer testar primeiro aumentando a fonte e a largura da sidebar, sem crescer a altura do botão; deixar `dock_btn_height` exposto no YAML para ajuste futuro se ele quiser).
- **Sistema de temas YAML obrigatório:** todo novo estilo/tamanho adicionado em `public_new/` deve ser integrado ao sistema de temas em `public_new/themes/default.yaml` e mapeado para variáveis CSS em `public_new/modules/services/theme-engine.js`.
- **Regras críticas do repositório (`AGENTS.md`):**
  - **NUNCA** fazer `git push` sem pedido explícito do usuário.
  - **NUNCA** rodar `cargo build --release` sem pedido explícito (nem precisa mexer em Rust aqui).
  - Não usar `@layer` se `html.legacy-ios` precisar continuar suportado (iOS < 15.4 não suporta `@layer`); preferir tokens CSS (`var(--...)`) e ordem de cascata limpa.
- **Ordem obrigatória:** o **Passo 1** deve ser o **review das tags `!important`** da área `sidebar / dock / macros` antes de adicionar novas regras, para limpar e organizar a cascata em vez de empilhar mais `!important`.

---

## 2. Dados Reais Coletados no Dispositivo do Usuário

O usuário utiliza o **Steam Deck com Windows 11**, escala do Windows em **100%**, Steam rodando em segundo plano (Desktop Layout), abrindo o navegador **Thorium** diretamente pela barra de tarefas do Windows. Ele também pressionou os botões frontais do Deck e atualizou o painel de diagnóstico (`public_new/modules/core/device_diag.js`, ativado via `?diag=1`).

```json
{
  "url": "http://pcfavela:4000/new/?diag=1",
  "screen": {
    "width": 1280,
    "height": 800,
    "availWidth": 1280,
    "availHeight": 748,
    "orientation": "landscape-primary"
  },
  "viewport": {
    "innerWidth": 1280,
    "innerHeight": 661,
    "outerWidth": 1280,
    "outerHeight": 748,
    "devicePixelRatio": 1,
    "visualViewport": {
      "width": 1280,
      "height": 661,
      "scale": 1
    }
  },
  "input": {
    "maxTouchPoints": 10,
    "pointerCoarse": false,
    "pointerFine": true,
    "anyPointerCoarse": true,
    "anyPointerFine": true,
    "hoverHover": true,
    "hoverNone": false,
    "anyHoverHover": true,
    "anyHoverNone": false
  },
  "display": {
    "landscape": true,
    "portrait": false,
    "fullscreen": false,
    "standalone": false
  },
  "identity": {
    "userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36",
    "platform": "Win32",
    "uaData": null,
    "uaDataHighEntropy": null
  },
  "gamepads": [],
  "appLayout": {
    "layoutMode": "mobile",
    "orientationPref": null,
    "bodyClasses": [
      "is-landscape",
      "screen-main"
    ]
  },
  "sidebarComputed": {
    "sidebar": {
      "w": 115,
      "h": 661,
      "fontSize": "16px",
      "fontWeight": "400",
      "lineHeight": "normal",
      "padding": "10px 8px"
    },
    "dockBtn": {
      "w": 84,
      "h": 42,
      "fontSize": "11px",
      "fontWeight": "900",
      "lineHeight": "12.1px",
      "padding": "4px 6px"
    },
    "scn": {
      "w": 98,
      "h": 17,
      "fontSize": "13px",
      "fontWeight": "700",
      "lineHeight": "normal",
      "padding": "0px"
    },
    "sceneInfo": {
      "w": 80.8,
      "h": 11,
      "fontSize": "10px",
      "fontWeight": "700",
      "lineHeight": "11px",
      "padding": "0px"
    },
    "macrosBox": {
      "w": 98,
      "h": 231.3,
      "fontSize": "16px",
      "fontWeight": "400",
      "lineHeight": "normal",
      "padding": "0px"
    },
    "macrosBtn": {
      "w": 98,
      "h": 83.3,
      "fontSize": "12px",
      "fontWeight": "700",
      "lineHeight": "normal",
      "padding": "15px 5px"
    }
  }
}
```

### Conclusões Técnicas dos Dados Reais
1. **User-Agent e Client Hints não identificam handheld Windows:** `userAgent` é Windows/Chrome comum e `uaData` é `null` (acesso via `http://`).
2. **Gamepad API não é confiável no Windows Desktop:** mesmo após apertar os botões frontais do Deck, `gamepads` permanece `[]` (o Steam em background mapeia o controle para mouse/teclado).
3. **Sinal certeiro para diferenciar handhelds de PCs e celulares:**
   - **Geometria lógica de handhelds:**
     - Steam Deck LCD/OLED (7" / 7.4", DPR 1): `screen = 1280×800` (viewport real com navegador: `1280×661`)
     - Nintendo Switch / Switch OLED (7", DPR 1): `1280×720`
     - ASUS ROG Ally / Ally X (7", 1080p a 150%): `1280×720`
     - Lenovo Legion Go (8.8", 1600p a 200%): `1280×800`
   - **Touch presente:** `navigator.maxTouchPoints > 0` (no Deck: `10`) e/ou `matchMedia('(any-pointer: coarse)').matches` (`true`). Isso separa handhelds de monitores/notebooks antigos `1280×800` sem touch.
   - **Não é celular/tablet móvel:** excluir `iphone|ipad|ipod|android` (celulares em landscape também têm `screen.width` bem abaixo de `1100px`).
   - **Reforço opcional para SteamOS Gaming Mode:** `/steam|valve/i.test(navigator.userAgent)`.
   - **Seleção manual unificada (3º botão de layout):** botão **HANDHELD (Steam Deck / ROG Ally)** ao lado de `MOBILE` e `DESKTOP` no modal de Configurações (`mixer_layout = 'mobile' | 'handheld' | 'desktop'` no `localStorage`). No primeiro acesso (sem valor salvo), a detecção automática escolhe `'handheld'` se detectar o aparelho; se o usuário clicar manualmente em um dos 3 botões, a escolha dele fica salva (cobrindo também casos como ROG Ally em 1920×1080 com escala 100%).
4. **Causa exata da ilegibilidade atual:**
   - Com `.sidebar` em `115px`, o `.dock-btn` fica com apenas **`84px`** de largura total (~`72px` úteis para texto) e **`11px`** de fonte (`font-weight: 900`).
   - `#scene-info` fica em **`10px`** (`11px` de altura) numa tela de 7" (~204–215 PPI).
   - Em `1280px` de largura total, subir `.sidebar` de `115px` → **`145px`** (apenas +30px, mantendo `1135px` para os faders) amplia a largura útil do `.dock-btn` de `84px` → **`114px`** (~`102px` de texto), permitindo `ROTEAMENTO`, `MEDIDORES` e `AUXS/BUS` em **`13px–14px`** com conforto e mantendo `.dock-btn` com **`42px`** de altura.

---

## 3. Diagnóstico Atual de `!important` em `public_new`

Auditoria realizada antes deste plano:

| Arquivo | Total de `!important` | Linhas |
|---|---|---|
| `public_new/style.css` | **868** (287 regras) | 10.313 |
| `public_new/styles/components/channel_strip.css` | **407** | 2.700 |
| `public_new/styles/screens/channel_setup/channel_setup_core.css` | 12 | 386 |
| `public_new/modules/FXS/fx.css` | 5 | 1.197 |
| `public_new/styles/screens/auxs_sends.css` | 2 | 26 |
| Demais arquivos em `public_new/styles/` | 0 | — |
| **Total em `public_new`** | **1.294** | — |

Dentro de `public_new/style.css`, o grupo **`sidebar / dock / macros`** concentra **93 regras e 333 declarações `!important`** (38% do arquivo):
- **Base sidebar/dock:** linhas `~963–1150`
- **Desktop (`body.layout-desktop`):** linhas `~1459–1538` e `~5747–5802`
- **Mobile Portrait (`body:not(.layout-desktop).is-portrait`):** linhas `~5107–5255`
- **Mobile Landscape / onde o Deck cai (`body:not(.layout-desktop):not(.is-portrait)`):** linhas `~5261–5463` (foco principal do Passo 1 e 2!)
- **Músico (`.sidebar-musician`):** linhas `~3916–4102`, `~5596–5721`, `~6032–6070` (NÃO alterar comportamento visual; só revisar/documentar)

### Ponto de atenção no JS
- `public_new/modules/components/sidebar.js` tem `syncModalOffsetToSidebar()` (linhas `~278–297`), que mede `sidebar.getBoundingClientRect().width` e atualiza `--sidebar-real-width` + `modal.style.right`. Sempre que `body.is-handheld` for ativada/desativada, chamar `syncModalOffsetToSidebar()` para manter modais e minifader colados na sidebar.
- Verificar no JS todos os pontos que setam `.style.*` inline na sidebar/dock (ex: `btn.style.backgroundColor`, `btn.style.color`, `scn.style.color`, `autoScaleElement(scn)`) para identificar quais `!important` no CSS existem legitimamente para vencer estilos inline.

---

## 4. Plano de Execução (Passo a Passo)

### Passo 1 — Review de `!important` da Sidebar / Dock / Macros (Documentação + Decisão)
1. Auditar as regras da área `sidebar / dock / macros` em `public_new/style.css` (priorizando o bloco landscape técnico `~5261–5463` e as regras base `~963–1150` que conflitam com ele).
2. Mapear qualquer `.style.*` inline aplicado por JS nesses elementos (`public_new/modules/components/sidebar.js`, `socket.js`, etc.).
3. Classificar cada declaração `!important` do escopo em:
   - **Manter:** precisa vencer inline style de JS ou estado imperativo (`.disabled`, `hide-macros`, ocultar `.dock-fs` em landscape).
   - **Melhorar (migrar para token CSS):** usado apenas por guerra de especificidade entre modos — substituir por `var(--sidebar-w)`, `var(--dock-btn-h)`, `var(--dock-btn-font-size)`, `var(--macros-font-size)`, etc.
   - **Remover:** redundante (sem regra concorrente ou duplicado).
4. Salvar/registrar o resultado do review de forma clara antes de editar o CSS. *(Não mexer nas regras de `.sidebar-musician` nem de `body.layout-desktop` além do estritamente necessário para eliminar conflito).*

### Passo 2 — Refatoração Cirúrgica de `!important` → Tokens CSS (Zero Mudança Visual)
1. Substituir os `!important` classificados como **Melhorar/Remover** no bloco `sidebar / dock / macros` (foco em landscape técnico `~5261–5463` e base `~963–1075`) por variáveis CSS com os mesmos valores default atuais:
   - `--sidebar-width: 115px`
   - `--dock-btn-height: 42px`
   - `--dock-btn-font-size: 11px`
   - `--sidebar-scn-font-size: 13px`
   - `--sidebar-scene-info-font-size: 10px`
   - `--sidebar-macros-font-size: 12px`
2. Garantir **zero regressão visual** em:
   - Desktop (`1920×1080`, `layout-desktop`)
   - Celular deitado (`667×375`, iPhone SE3)
   - Celular em pé (`375×667`, `is-portrait`)
   - Modo músico (`.sidebar-musician`)

### Passo 3 — Modo de Layout `handheld` (`body.is-handheld`) + 3º Botão no Config
1. Integrar `'handheld'` diretamente no `layoutMode` / `mixer_layout` (`'mobile' | 'handheld' | 'desktop'`) sem criar nova categoria no menu:
   - **Primeiro acesso (quando `localStorage.getItem('mixer_layout')` não existe):** executa função pura `isDetectedHandheld()` para decidir o padrão inicial:
     - Retorna `true` quando está em landscape (`window.innerWidth > window.innerHeight`), não é dispositivo mobile tradicional (`!/iphone|ipad|ipod|android/i.test(navigator.userAgent)`), e atende um dos critérios:
       - **Handheld Windows/Linux/Switch por geometria + touch:** `screen.width >= 1100 && screen.width <= 1400 && screen.height >= 650 && screen.height <= 900 && (navigator.maxTouchPoints > 0 || matchMedia('(any-pointer: coarse)').matches)`
       - **SteamOS Gaming Mode (reforço):** `/steam|valve/i.test(navigator.userAgent)`
     - Se `true`, inicia em `'handheld'`; caso contrário, inicia em `'mobile'`.
   - **Comportamento dos 3 modos (em `setLayoutMode(mode)` e no boot em `globals.js`):**
     - `'mobile'` → remove `layout-desktop` e `is-handheld`
     - `'handheld'` → remove `layout-desktop` e adiciona `is-handheld` (herda 100% do modo mobile + aplica os ajustes de handheld atuais e futuros; em modo músico nunca ativa `is-handheld`)
     - `'desktop'` → adiciona `layout-desktop` e remove `is-handheld`
   - Aceitar também override temporário via query `?handheld=on|off` para testes rápidos.
   - Chamar `syncModalOffsetToSidebar()` e `updateDockScrollIndicators()` sempre que o modo mudar ou em `resize` / `orientationchange`.
2. Adicionar o 3º botão **HANDHELD** (ex: `HANDHELD (DECK/ALLY)` ou `HANDHELD` com subtítulo `Steam Deck / ROG Ally`) ao lado de `btnLayoutMobile` e `btnLayoutDesktop` em `public_new/index.html`, atualizando `updateLayoutButtons()` em `sidebar.js` para destacar o botão ativo.

### Passo 4 — Integração com Temas YAML (`sidebar_handheld:`) em `public_new`
1. Em `public_new/themes/default.yaml`, adicionar a seção `sidebar_handheld:`:
   ```yaml
   # Sidebar Handheld (Steam Deck, ROG Ally, Legion Go, etc.)
   sidebar_handheld:
     width: 145px
     dock_btn_font_size: 13.5px
     dock_btn_height: 42px
     scn_font_size: 15px
     scene_info_font_size: 12px
     macros_font_size: 14px
   ```
2. Em `public_new/modules/services/theme-engine.js`, mapear `theme.sidebar_handheld` para variáveis CSS `--hh-sidebar-*`:
   - `--hh-sidebar-width`
   - `--hh-dock-btn-font-size`
   - `--hh-dock-btn-height`
   - `--hh-scn-font-size`
   - `--hh-scene-info-font-size`
   - `--hh-macros-font-size`
3. Em `public_new/style.css`, adicionar o bloco limpo (sem `!important` desnecessário, aproveitando os tokens do Passo 2) para `body.is-handheld:not(.layout-desktop):not(.is-portrait)`:
   - `.sidebar:not(.sidebar-musician)` → `width: var(--hh-sidebar-width, 145px)`
   - `.sidebar:not(.sidebar-musician) .dock-btn` → `font-size: var(--hh-dock-btn-font-size, 13.5px); height: var(--hh-dock-btn-height, 42px); min-height: var(--hh-dock-btn-height, 42px);`
   - `.sidebar:not(.sidebar-musician) #scn` → `font-size: var(--hh-scn-font-size, 15px)`
   - `.sidebar:not(.sidebar-musician) #scene-info` → `font-size: var(--hh-scene-info-font-size, 12px)`
   - `.sidebar:not(.sidebar-musician) .sidebar-macros .btn-macros` → `font-size: var(--hh-macros-font-size, 14px)`
   - Atenção ao `autoScaleElement(scn)` se existir em `sidebar.js`: garantir que respeite o novo tamanho base no handheld.

### Passo 5 — Validação Técnica e Visual
1. Validar sintaxe de todos os arquivos JS editados com `node --check`.
2. Validar carregamento do YAML e aplicação das variáveis CSS pelo `ThemeEngine`.
3. Verificar a matriz de viewports (sem mexer no servidor ao vivo):
   - **Steam Deck (`1280×661` / `screen 1280×800`, touch=10):** `is-handheld` ativo, sidebar `145px`, `.dock-btn` `42px` altura / `13.5px` fonte, `ROTEAMENTO`/`MEDIDORES`/`AUXS/BUS` legíveis sem estourar, modais e minifader alinhados (`--sidebar-real-width: 145px`).
   - **Desktop (`1920×1080`, `layout-desktop`):** inalterado.
   - **iPhone SE3 landscape (`667×375`) e portrait (`375×667`):** `is-handheld` inativo, layout inalterado.
   - **Modo Músico:** inalterado.
4. Decidir com o usuário se mantém `public_new/modules/core/device_diag.js` (já é inativo sem `?diag=1`, útil para diagnóstico futuro).
5. Fazer commit local (sem `git push` até pedido explícito do usuário).

---

## 5. Arquivos Envolvidos

| Arquivo | Papel na Implementação |
|---|---|
| `public_new/style.css` | Review/limpeza de `!important` da sidebar + tokens CSS + bloco `body.is-handheld` |
| `public_new/themes/default.yaml` | Nova seção `sidebar_handheld:` |
| `public_new/modules/services/theme-engine.js` | Mapeamento de `theme.sidebar_handheld` → `--hh-*` |
| `public_new/modules/core/globals.js` | Inicialização de `layoutMode` (`'mobile' | 'handheld' | 'desktop'`) com detecção automática no primeiro acesso |
| `public_new/modules/components/sidebar.js` | `setLayoutMode('handheld')`, `updateLayoutButtons()` (3 botões) e chamada de `syncModalOffsetToSidebar()` |
| `public_new/index.html` | 3º botão **HANDHELD (Steam Deck / ROG Ally)** junto com `MOBILE` e `DESKTOP` no modal de Configurações |
| `public_new/modules/core/device_diag.js` | Já implementado (ativo apenas em `?diag=1`) |
