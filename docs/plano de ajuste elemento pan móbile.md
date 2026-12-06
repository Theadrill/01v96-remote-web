# Plano de ajuste — Elemento PAN no mobile

> Documento autossuficiente para implementação em outra sessão. Leia até o fim antes de alterar qualquer arquivo.

## 1. Contexto do projeto

- Repositório: `C:\PROJETOS\01v96-remote-web` (app de controle remoto da mesa Yamaha 01V96).
- Frontend novo: `public_new/` (HTML/CSS/JS puro, carregado diretamente pelo `index.html`; não há bundler).
- O app tem três modos de layout globais: `desktop`, `mobile` e `handheld`.
  - A variável global é `layoutMode` (definida em `public_new/modules/core/globals.js`).
  - Qualquer layout diferente de `desktop` usa a UI mobile/handheld.
- A tela envolvida é o modal de configuração de canal ("Central de Edição"), aba **Routing/ETC**.
  - O corpo do modal é `.ch-modal-body`.
  - A função que renderiza a aba é `window.renderRouting(chIdx)` em `public_new/modules/screens/channel_setup/channel_setup_routing.js`.
  - O `chIdx` pode ser um input comum (`0–31`) ou um ST IN (`60–67`).
- Canais podem estar pareados (`chData.paired`) com um parceiro (`chData.pairedWith`).
- ST IN (`60–67`) é sempre tratado como pareado internamente e usa os canais lógicos `32–39`.

## 2. Problema atual

No layout mobile, o painel de PAN da aba Routing/ETC mostra **um único slider** e ele controla apenas o canal aberto (`primaryLogicCh`), mesmo quando o canal está pareado. No desktop aparecem duas barras, uma por canal do par.

Motivos no código atual:

1. O markup mobile visível é o `.etc-pan-container` com um único `<input type="range">`.
2. Existe um bloco antigo com duas trilhas (`.etc-pan-legacy`), mas ele está permanentemente escondido por CSS:
   ```css
   .etc-pan-legacy {
       display: none;
   }
   ```
3. O slider visível usa `chIdx` no `id`, mas envia `primaryLogicCh` no `setPan`. Para ST IN isso está errado: o servidor espera o ID global (`60–67`), não o canal lógico (`32–39`).

## 3. Objetivo

No mobile, quando o canal estiver pareado:

- Manter **uma única caixa de PAN**.
- Exibir **duas barras dentro dessa caixa**, uma por canal do par.
- Cada barra deve:
  - ter o rótulo amigável do canal antes dela;
  - controlar apenas o seu canal;
  - ter marcação central `C`;
  - **não exibir valor numérico à direita** (decisão de produto: economizar espaço).
- O botão RESETAR do topo deve resetar **os dois canais**.
- Duplo toque em qualquer uma das barras deve resetar **os dois canais**.

Quando o canal **não** estiver pareado:

- Manter exatamente o visual atual: uma barra com rótulos `L` / `C` / `R` e reset individual.

## 4. Fora do escopo (não alterar)

- **Não** adicionar PAN nos cards/faders mobile (`ChannelStrip._buildMobileHTML`). O PAN foi escondido de propósito no mobile para economizar espaço.
- **Não** alterar o PAN do desktop (`ChannelStrip`, `main_view.js`, `outs_view.js`). Numa sessão futura os rótulos `L`/`R` do desktop serão trocados pelos nomes/IDs dos canais.
- **Não** alterar backend Rust, protocolo MIDI ou lógica de pareamento.
- **Não** mexer em mix/bus/master nesta tela.

## 5. Regras de IDs, estado e servidor

### 5.1 IDs globais de PAN

O desktop e o servidor usam o **ID global** do canal no `setPan`:

| Tipo | IDs aceitos pelo servidor |
|---|---|
| Inputs | `0–31` |
| ST IN | `60–67` |
| Master | `52` |

Referências:
- `server_rust/src/midi/pan.rs` → `global_channel_to_pan_index()`
- `public_new/modules/screens/outs_view.js` → para ST IN usa `stGlobalId` (`60–67`) no `setPan`.

O mobile atual passa o canal lógico para ST IN (`32–39`), o que o servidor ignora. Isso deve ser corrigido.

### 5.2 Conversão canal lógico → ID global de PAN

Criar um helper local em `channel_setup_routing.js`:

```js
function getPanGlobalId(logicCh) {
    if (logicCh >= 32 && logicCh <= 39) return 60 + (logicCh - 32);
    return logicCh;
}
```

- Inputs `0–31` → permanece `0–31`.
- ST IN lógico `32–39` → global `60–67`.
- Master/mix/bus não passam por essa tela.

### 5.3 Estado do canal

Usar a função global existente:

```js
getChannelStateById(globalId)
```

Ela já trata:
- `0–31` → `channelStates[id]`
- `60–67` → `channelStates[32 + (id - 60)]`

Portanto, para ST IN, `getChannelStateById(60).pan` acessa corretamente o pan do lado L.

### 5.4 Rótulos amigáveis

Usar a função global existente:

```js
window.getChannelLabel(globalId)
```

Retornos:
- Input `20` → `CH 21`
- Input `21` → `CH 22`
- ST IN global `60` → `ST IN 1L`
- ST IN global `61` → `ST IN 1R`

Fallback, caso a função não exista:

```js
`CH ${globalId + 1}`
```

### 5.5 Sincronização via socket

Em `public_new/modules/services/socket.js`, o evento `kPan` já faz:

```js
const panSlider = document.getElementById(`etcPanSl-${d.channel}`);
if (panSlider) panSlider.value = d.value;
```

O servidor transmite o ID global (`d.channel`). Se os dois sliders forem criados com `id="etcPanSl-${globalId}"`, o sync já funcionará para os dois canais, inclusive ST IN. **Não é necessário alterar `socket.js`**, pois não haverá valor numérico para sincronizar.

## 6. Comportamento visual desejado

### 6.1 Canal não pareado

Manter a estrutura atual:

```html
<div class="etc-pan-container">
    <p class="etc-pan-title">Pan</p>
    <div class="etc-pan-body">
        <div class="etc-pan-box">
            <button type="button" class="etc-pan-reset" onclick="resetMobilePanPair([globalCh])">resetar</button>
            <div class="etc-pan">
                <div class="etc-pan-labels">
                    <span>L</span>
                    <span class="etc-pan-center">C</span>
                    <span>R</span>
                </div>
                <input type="range" id="etcPanSl-${globalCh}" class="dyn-slider etc-pan-slider"
                       min="-63" max="63" step="1" value="${panVal}"
                       oninput="onMobilePanChange(event, ${globalCh})"
                       onpointerup="onMobilePanTap(event, [${globalCh}])">
            </div>
        </div>
    </div>
</div>
```

### 6.2 Canal pareado (inputs e ST IN)

Uma caixa, duas linhas:

```html
<div class="etc-pan-container">
    <p class="etc-pan-title">Pan</p>
    <div class="etc-pan-body">
        <div class="etc-pan-box">
            <button type="button" class="etc-pan-reset" onclick="resetMobilePanPair([20, 21])">resetar</button>
            <div class="etc-pan-pair">
                <div class="etc-pan-row">
                    <span class="etc-pan-ch-label">CH 21</span>
                    <input type="range" id="etcPanSl-20" class="dyn-slider etc-pan-slider"
                           min="-63" max="63" step="1" value="0"
                           oninput="onMobilePanChange(event, 20)"
                           onpointerup="onMobilePanTap(event, [20, 21])">
                </div>
                <div class="etc-pan-row">
                    <span class="etc-pan-ch-label">CH 22</span>
                    <input type="range" id="etcPanSl-21" class="dyn-slider etc-pan-slider"
                           min="-63" max="63" step="1" value="0"
                           oninput="onMobilePanChange(event, 21)"
                           onpointerup="onMobilePanTap(event, [20, 21])">
                </div>
            </div>
        </div>
    </div>
</div>
```

Observações:
- A ordem é sempre **canal principal primeiro, parceiro depois**, igual à ordem das caixas de patch.
- Se o canal aberto for o parceiro (ex.: `chIdx = 21`), a ordem será `CH 22` depois `CH 21`, mantendo a mesma lógica dos patches.
- Para ST IN, os rótulos serão `ST IN nL` / `ST IN nR` e os IDs globais `60/61`, `62/63`, etc.
- A marcação central `C` será desenhada no próprio track do range via CSS (ver seção 7.3), ficando atrás do thumb.
- Não há valor numérico à direita.

## 7. Implementação detalhada

### 7.1 Substituir o bloco de PAN em `channel_setup_routing.js`

No arquivo `public_new/modules/screens/channel_setup/channel_setup_routing.js`, dentro de `window.renderRouting`, substituir o trecho que hoje vai de `const getPanTrackHTML = (ch) => {` até o fechamento de `panSectionHTML` (aproximadamente linhas 93–163).

O trecho atual inclui:
- `getPanTrackHTML`
- `tracksHTML`
- cálculo de `etcPanVal`
- `isMobilePan`
- `panSectionHTML` com `.etc-pan-legacy` e `.etc-pan-container`

Substituir por uma implementação como esta (ajustar nomes/estilo conforme o padrão do arquivo):

```js
    const getPanValue = (ch) => {
        const stateRef = getChannelStateById(ch);
        return stateRef && stateRef.pan !== undefined ? stateRef.pan : 0;
    };

    // ST IN lógico 32-39 usa global 60-67 no servidor/desktop.
    const getPanGlobalId = (logicCh) => {
        if (logicCh >= 32 && logicCh <= 39) return 60 + (logicCh - 32);
        return logicCh;
    };

    const isMobilePan = typeof layoutMode !== 'undefined' && layoutMode !== 'desktop';

    const panChannels = [];
    if (isMobilePan) {
        panChannels.push(getPanGlobalId(primaryLogicCh));
        if (isPaired && partnerLogicCh !== null) {
            panChannels.push(getPanGlobalId(partnerLogicCh));
        }
    }

    const renderPairedPanRow = (globalCh) => {
        const label = typeof window.getChannelLabel === 'function'
            ? window.getChannelLabel(globalCh)
            : `CH ${globalCh + 1}`;

        return `
            <div class="etc-pan-row">
                <span class="etc-pan-ch-label">${label}</span>
                <input type="range" id="etcPanSl-${globalCh}" class="dyn-slider etc-pan-slider"
                       min="-63" max="63" step="1" value="${getPanValue(globalCh)}"
                       oninput="onMobilePanChange(event, ${globalCh})"
                       onpointerup="onMobilePanTap(event, [${panChannels.join(',')}])">
            </div>
        `;
    };

    const panSectionHTML = isMobilePan ? `
        <div class="etc-pan-container">
            <p class="etc-pan-title">Pan</p>
            <div class="etc-pan-body">
                <div class="etc-pan-box">
                    <button type="button" class="etc-pan-reset"
                            onclick="resetMobilePanPair([${panChannels.join(',')}])">resetar</button>
                    ${panChannels.length > 1 ? `
                        <div class="etc-pan-pair">
                            ${panChannels.map(renderPairedPanRow).join('')}
                        </div>
                    ` : `
                        <div class="etc-pan">
                            <div class="etc-pan-labels">
                                <span>L</span>
                                <span class="etc-pan-center">C</span>
                                <span>R</span>
                            </div>
                            <input type="range" id="etcPanSl-${panChannels[0]}" class="dyn-slider etc-pan-slider"
                                   min="-63" max="63" step="1" value="${getPanValue(panChannels[0])}"
                                   oninput="onMobilePanChange(event, ${panChannels[0]})"
                                   onpointerup="onMobilePanTap(event, [${panChannels[0]}])">
                        </div>
                    `}
                </div>
            </div>
        </div>
    ` : '';
```

Cuidados:
- `getChannelStateById`, `getChannelLabel`, `layoutMode`, `primaryLogicCh`, `partnerLogicCh` e `isPaired` já existem no escopo/global. Não recriar.
- Não usar `chIdx` para o PAN; usar sempre os IDs globais calculados.
- O bloco `etc-pan-legacy` inteiro deve desaparecer.
- `getPanTrackHTML` e `tracksHTML` ficam sem uso e devem ser removidos.

### 7.2 Substituir as funções de interação do PAN mobile

No mesmo arquivo, o trecho atual (aproximadamente linhas 257–297) contém:

- `onMobilePanChange`
- `resetMobilePanToCenter`
- `onMobilePanTap`

Substituir por algo equivalente a:

```js
let mobilePanTapTimer = null;
let mobilePanLastTapTime = 0;

window.onMobilePanChange = function(e, ch) {
    const newPan = parseInt(e.target.value, 10);
    const state = getChannelStateById(ch);
    if (state) state.pan = newPan;
    if (appReady && typeof socket !== 'undefined' && socket) {
        socket.emit('setPan', { channel: ch, value: newPan });
    }
};

window.resetMobilePanPair = function(channels) {
    if (!Array.isArray(channels)) channels = [channels];

    channels.forEach((ch) => {
        const el = document.getElementById(`etcPanSl-${ch}`);
        if (el) el.value = 0;

        const state = getChannelStateById(ch);
        if (state) state.pan = 0;

        if (appReady && typeof socket !== 'undefined' && socket) {
            socket.emit('setPan', { channel: ch, value: 0 });
        }
    });
};

window.onMobilePanTap = function(e, channels) {
    const now = Date.now();

    if (now - mobilePanLastTapTime < 300) {
        if (mobilePanTapTimer) {
            clearTimeout(mobilePanTapTimer);
            mobilePanTapTimer = null;
        }
        mobilePanLastTapTime = 0;
        resetMobilePanPair(channels);
        e.preventDefault();
        e.stopPropagation();
    } else {
        mobilePanLastTapTime = now;
        mobilePanTapTimer = setTimeout(() => {
            mobilePanLastTapTime = 0;
            mobilePanTapTimer = null;
        }, 300);
    }
};
```

Observações:
- `resetMobilePanToCenter` pode ser removida, pois só era usada aqui. Se preferir manter compatibilidade, criar um wrapper, mas não deixar código morto sem necessidade.
- O duplo toque em qualquer barra do par reseta os dois canais, pois a lista `channels` é a mesma para as duas barras.
- O reset também atualiza o `.value` dos dois sliders, além de estado + socket.

### 7.3 CSS em `public_new/style.css`

Remover:

```css
.etc-pan-legacy {
    display: none;
}
```

Manter as regras existentes de:
- `.etc-pan-container`
- `.etc-pan-title`
- `.etc-pan-body`
- `.etc-pan-box`
- `.etc-pan-reset`
- `.etc-pan`
- `.etc-pan-labels`
- `.etc-pan-center`
- `.etc-pan-slider.dyn-slider::-webkit-slider-thumb`
- `.etc-pan-slider.dyn-slider::-moz-range-thumb`

Adicionar as regras abaixo (próximo ao bloco existente de `.etc-pan-*`):

```css
.etc-pan-pair {
    width: 100%;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 10px;
}

.etc-pan-row {
    width: 100%;
    min-height: 36px;
    display: flex;
    align-items: center;
    gap: 10px;
}

.etc-pan-ch-label {
    flex: 0 0 auto;
    font-size: 9px;
    font-weight: 700;
    color: #888;
    letter-spacing: 0.5px;
    text-transform: uppercase;
    white-space: nowrap;
}

.etc-pan-row .etc-pan-slider {
    flex: 1;
    min-width: 0;
}

/* Marcação central C desenhada no próprio track, atrás do thumb. */
.etc-pan-row .etc-pan-slider::-webkit-slider-runnable-track {
    background:
        linear-gradient(#777, #777) center / 1px 100% no-repeat,
        #333;
}

.etc-pan-row .etc-pan-slider::-moz-range-track {
    background:
        linear-gradient(#777, #777) center / 1px 100% no-repeat,
        #333;
}
```

Notas:
- O seletor `.etc-pan-row .etc-pan-slider` tem especificidade suficiente para sobrescrever o fundo padrão de `.dyn-slider`.
- A linha central é desenhada no track do próprio input; o thumb continua por cima, então não fica “cortando” o thumb.
- A altura mínima de 36px evita que os thumbs (24px de altura no `.dyn-slider`) encostem entre as linhas.
- O rótulo pode crescer (`ST IN 1L`), por isso `white-space: nowrap` e `flex: 0 0 auto`.
- O botão RESETAR continua absoluto no topo central; não precisa de ajuste.

### 7.4 Cache busting no `index.html`

Como o projeto não usa bundler e o navegador pode cachear JS/CSS, atualizar as versões em `public_new/index.html`:

- Linha que carrega `style.css?v=1.0.11` → incrementar para `?v=1.0.12`.
- Linha que carrega `modules/screens/channel_setup/channel_setup_routing.js?v=11` → incrementar para `?v=12`.

Manter o padrão de versionamento existente no arquivo.

## 8. Checklist de validação

- [ ] Input não pareado: uma barra, rótulos L/C/R, reset individual.
- [ ] Input pareado: duas linhas na mesma caixa, rótulos `CH n` / `CH n+1`, marcação C em cada linha.
- [ ] Botão RESETAR do par reseta os dois canais (slider + estado + socket).
- [ ] Duplo toque em qualquer barra do par reseta os dois canais.
- [ ] Arrastar a barra L altera só o canal L; arrastar a barra R altera só o canal R.
- [ ] Abrir o canal parceiro mantém a ordem principal/parceiro igual à das caixas de patch.
- [ ] ST IN: duas linhas `ST IN nL` / `ST IN nR`; comandos chegam com IDs globais `60/61` etc.
- [ ] Pan vindo do servidor atualiza a barra correta em tempo real, inclusive a do parceiro.
- [ ] Layout desktop permanece inalterado.
- [ ] Layouts `mobile` e `handheld` se comportam igual.
- [ ] Nenhum `id` duplicado de slider na tela.
- [ ] Nenhuma referência restante a `etc-pan-legacy`, `getPanTrackHTML`, `tracksHTML` ou `resetMobilePanToCenter`.

## 9. Riscos e cuidados

1. **Altura/touch:** duas barras dentro de uma caixa precisa de altura mínima por linha. Não reduzir abaixo de ~36px.
2. **Largura:** rótulos como `ST IN 1L` ocupam mais espaço; garantir que o slider tenha `flex:1; min-width:0`.
3. **IDs duplicados:** usar sempre `globalId`; nunca abrir duas telas simultâneas com o mesmo id.
4. **ST IN:** não voltar a passar canal lógico `32–39` no `setPan`; o servidor só entende `60–67`.
5. **Desktop:** não alterar `ChannelStrip` nem os rótulos L/R agora.
6. **Cache:** se o navegador não refletir as mudanças, verificar o bump de versão no `index.html`.

## 10. Referências úteis no código atual

- `public_new/modules/screens/channel_setup/channel_setup_routing.js`
  - `window.renderRouting` (bloco de PAN, funções de reset/tap)
- `public_new/style.css`
  - bloco `.etc-pan-*` (~linhas 2327–2413)
  - `.dyn-slider` (~linhas 4297–4328)
- `public_new/modules/core/globals.js`
  - `getChannelStateById` (~linhas 407–423)
  - `window.getChannelLabel` (~linhas 425–432)
  - `layoutMode` (~linhas 343–355)
- `public_new/modules/services/socket.js`
  - evento `kPan` (~linhas 200–218)
- `public_new/modules/screens/outs_view.js`
  - referência de PAN para ST IN com IDs globais `60–67` (~linhas 247–319)
- `server_rust/src/midi/pan.rs`
  - `global_channel_to_pan_index` (~linhas 42–54)
- `server_rust/src/socket_handlers.rs`
  - handler `setPan` (~linhas 496–549)

## 11. Prompt para a sessão de implementação

```text
Leia o documento docs/plano de ajuste elemento pan móbile.md e implemente exatamente o plano descrito.

Resumo: no layout mobile, a aba Routing/ETC deve mostrar duas barras de PAN dentro da mesma caixa quando o canal estiver pareado. Cada barra usa o rótulo do canal via getChannelLabel, controla apenas o seu canal pelo ID global de PAN (0-31 inputs, 60-67 ST IN), tem marcação central C e não mostra valor numérico. O botão RESETAR e o duplo toque resetam os dois canais. Canal não pareado mantém a UI atual de uma barra.

Altere apenas public_new/modules/screens/channel_setup/channel_setup_routing.js e public_new/style.css, e faça o bump de versão em public_new/index.html. Remova o bloco morto etc-pan-legacy e seu CSS. Não mexa no PAN do desktop nem nos cards/faders mobile. Não faça push. Ao terminar, valide a sintaxe do JS e liste os arquivos alterados e o checklist de validação atendido.
```
