# Plano de limpeza dos overrides duplicados de `styles.css`

Data: 2026-12-11 (issue #22). Análise feita por script sobre o `master`
`2043ef7` (3.127 linhas). Nada aqui foi executado além da remoção segura
descrita em "Já removido".

## Como o arquivo cresceu

O `styles.css` tem uma base organizada por seções (linhas 1–1930) e, a
partir da linha 1931, camadas de correção anexadas ao final, uma por
issue, cada uma re-declarando seletores da base:

| Linhas | Seção | Origem |
| --- | --- | --- |
| 1931–2466 | Responsive | base |
| 2467–2551 | Ajustes de refinamento solicitados | — |
| 2552–2715 | Consultoria flutuante | — |
| 2716–2845 | Correções de layout: catálogo responsivo, consultoria ancorada e booking em tela cheia | #27 |
| 2846–3015 | Filtros do catálogo: abas leves e transparentes | — |
| 3016–3027 | Inline validation feedback | #26 |
| 3028–3038 | Foco, rolagem e estados dos modais | #25 |
| 3039–3096 | Booking review and post-confirmation states | #24 |
| 3097–3127 | Backdrop cobre a maior altura, conteúdo termina no viewport visível (dvh) | #39 / #40 |

## Classificação

### (a) Duplicata exata segura — já removida

- `.filter-tabs::-webkit-scrollbar { display: none; }` aparecia duas vezes
  com declarações idênticas: linha 754 (base) e linha 2860 (seção de
  filtros). A segunda ocorrência foi removida na issue #22. Nenhuma
  mudança visual: mesmo seletor, mesmas declarações, a regra da base
  continua valendo.

Nenhuma outra regra completa é duplicata exata no mesmo contexto.

### (b) Override intencional — manter

- `.filter-tabs` e `.filter-btn` (linhas 742 e 2847): a seção de filtros
  redeclara as abas com outro desenho (sem aparência de botão, com
  borda inferior). É override deliberado, não duplicata.
- Seletores repetidos dentro de `@media (max-width: 780px)` e
  `@media (max-width: 520px)`: são ajustes por breakpoint, não
  duplicatas. Removê-los mudaria o layout mobile.
- `.modal-backdrop`, `#bookingModal`, `#procedureDetailsModal` no final
  do arquivo (linhas 3097–3127): correção do PR #40 para as ações do
  modal não ficarem atrás da barra do navegador no Chrome/Brave.
  Não tocar sem reteste no smartphone.

### (c) Precisa de decisão — não mexer sem o Rafael

- **Blocos `@media` repetidos:** há 15 blocos `@media`, com
  `@media (max-width: 780px)` em 4 blocos separados,
  `@media (max-width: 520px)` em 4 blocos separados e
  `@media (prefers-reduced-motion: reduce)` em 3 blocos separados.
  Fundir cada breakpoint num único bloco reduziria o arquivo, mas é
  refatoração ampla: exige comparar regra por regra (a ordem de cascata
  entre as camadas importa) e revalidar os breakpoints no smartphone e
  no desktop. Fora do escopo da #22 ("introduzir refatorações amplas
  sem necessidade demonstrada").
- **Seções sobrepostas de modal:** as seções das linhas 1236–1546
  (Modals), 3028–3038 (#25) e 3097–3127 (#39/#40) se sobrepõem; qualquer
  consolidação precisa de reteste visual do fluxo de agendamento
  completo no smartphone.

## Próximos passos sugeridos (fora desta issue)

1. Criar uma issue só para fundir os blocos `@media` por breakpoint,
   com reteste de breakpoints (1050 / 780 / 600 / 520) no smartphone e
   no desktop antes do merge.
2. Depois, uma issue para consolidar as seções de modal, com reteste
   do fluxo completo de agendamento no smartphone (o comportamento da
   barra do navegador não é observável em captura de tela).
3. Só então considerar uma reescrita maior do CSS, se ainda fizer
   sentido.
