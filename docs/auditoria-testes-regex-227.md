# Auditoria de regex nos testes de frontend — issue #227

Objetivo: reduzir o acoplamento de `tests/frontend-design-v1.test.mjs` à
implementação textual de `js/main.js` e dos arquivos CSS, substituindo
verificações frágeis por comportamento observável no navegador
(Playwright), sem apagar proteções válidas e sem mudar o produto —
exceto a correção de cascata registrada no fim deste documento, que a
própria migração expôs.

## Removidas e substituídas por Playwright

Cobertura nova em `tests/e2e/procedure-details-modal.spec.js`
(mobile 390×844 com toque e desktop 1280×900), somada aos smoke tests
existentes em `tests/e2e/frontend-smoke.spec.js`:

| Asserção textual removida | Substituição comportamental |
| --- | --- |
| Extração de regras CSS por regex e especificidade contando `.` no seletor (#222) | Animação computada do sheet durante o fechamento mobile é `detailsSheetExitToFloor` (0,62 s): resultado efetivo da cascata |
| Assinatura de `closeActiveModal`, `skipAnimation`, `pendingModalClose`, ordem de limpeza (#222) | Fechar e reabrir durante a animação de saída mantém o modal aberto e interativo após o tempo da animação; swipe longo fecha sem animação CSS de saída por cima e reabre limpo |
| Fallback de destaques, clamp do desconto Pix, binding do swipe e reset de scroll em `main.js` | Destaques (3) e preço Pix exibidos para Volume Brasileiro e Remoção; guardas do gesto (corpo rolado, handle, controle interativo); reabrir volta o scroll ao topo |
| Hero, manutenção, `CONFIG.PIX_DISCOUNT_PERCENT` e `dataset.procId` do CTA | Título, duração, manutenção, preço/Pix, `alt`/`src` do hero exibidos; CTA abre o agendamento do procedimento exibido |
| Regras CSS textuais do modal (#219, #175, overrides mobile) | Estilos computados: margin/radius/animação do sheet, padding/gap/overflow do body, grid de estatísticas em 3 colunas, handle fixo, shell transparente, viewport dinâmico e scroll lock (smoke) |
| Parallax e backdrop por regex (#221) | Durante o arraste real: hero translada mais que o sheet, variável de opacidade cai e o alfa computado do backdrop diminui; swipe curto restaura tudo |
| Waitlist por regex (#175) | Layout computado do sheet/body, swipe pelo handle fecha, `prefers-reduced-motion` zera a animação |
| Resumo da revisão por regex em `renderBookingReview` (#150) | Smoke de agendamento marca remoção e valida resumo com intervalo de horário, linha de remoção, total, ausência de alergia/endereço, CTA "Confirmar" e progresso "Pagamento" |

Cenários do modal cobertos: abertura, fechamento por botão, backdrop
(desktop, fora do shell centralizado) e Escape, swipe curto (volta) e
longo (fecha) com reset do gesto, reabertura durante fechamento,
`prefers-reduced-motion` (sem animação espacial, sem swipe, fechamento
imediato) e estado final interativo com foco restaurado.

## Mantidas, com justificativa

Permanecem em `tests/frontend-design-v1.test.mjs` apenas contratos
estruturais/estáticos que o navegador não expõe de forma mais direta ou
que exigiriam fluxos completos (pagamento/sucesso) para observar:

- Tokens cromáticos, ausência de tokens órfãos e contraste AA calculado
  a partir dos valores declarados.
- Ausência de colisão de `@keyframes` entre Home e pagamentos e de
  keyframes órfãos (contrato global de nomes).
- Widget de consultoria preservado, oculto e inerte nos dois HTML
  (`index.html` e `homologacao.html`), abaixo dos modais.
- Estados CSS de controles, alvos de toque/foco e componentes usados,
  incluindo sheets de pagamento.
- Escala tipográfica global de 85% e ausência de `font-size` em px.
- Estrutura HTML/CSS da revisão/pagamento (#150): ordem do formulário,
  rodapé fora do scroll, textos das opções e título acessível. O
  comportamento do resumo migrou para o smoke de agendamento.

Nenhum teste restante lê `js/main.js`. Ao adicionar cobertura nova,
prefira Playwright; regex só quando o contrato for o próprio
texto/estrutura.

## Bug exposto pela migração (correção mínima incluída)

O teste de swipe curto falhou no alfa computado do backdrop: ele
permanecia `rgba(28, 22, 19, .58)` durante o arraste. Causa:
`css/schedule-v1.css` carrega depois de `styles.css` e ancora o fundo
legado em `#procedureDetailsModal` (especificidade de ID), vencendo
`.details-v1-backdrop` (classe). Ou seja, a variável
`--details-backdrop-opacity` da #221 nunca afetava o fundo computado —
a regex antiga só conferia que o texto da regra existia.

Correção: a regra do backdrop de detalhes em `styles.css` passou a
`#procedureDetailsModal.details-v1-backdrop`, restaurando o
comportamento já mergeado na #221 (backdrop clareia durante o swipe).
A regra de saída e os seletores de `prefers-reduced-motion` foram
alinhados para a mesma especificidade
(`#procedureDetailsModal.details-v1-backdrop.is-closing`), para o
fade-out do backdrop continuar vencendo a animação de entrada — ponto
levantado na revisão do PR. Nenhuma outra regra visual foi alterada.
