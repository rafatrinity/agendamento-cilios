# Atelier Cílios — Agendamento

Site de agendamento do Atelier Cílios (lash design). O frontend é um site
estático hospedado no **GitHub Pages**; o backend é um serviço Node.js sem
framework, hospedado no **Cloud Run**, que valida o agendamento contra o
catálogo e a agenda da profissional no Google Calendar.

## Como funciona

1. O frontend (`index.html` + `styles.css` + `js/`) exibe os procedimentos
   e consulta a disponibilidade real no backend (`GET /freebusy`).
2. O cliente escolhe data e horário e confirma o agendamento
   (`POST /book`). O backend revalida catálogo, horário, conflito e
   duplicidade no servidor e cria o evento no Google Calendar.
3. Depois de criar o evento, o backend avisa a profissional por WhatsApp
   (template `notificacao_profissional`, nunca para a cliente) e informa o
   status por destinatário na resposta, em `notifications`. Se a
   notificação falhar, o agendamento continua registrado; a profissional
   confirma com a cliente pelo link `wa.me` da mensagem.
4. O login com Google no frontend é opcional e serve só para preencher o
   nome da cliente; o agendamento em si não depende dele.

## Estrutura

| Caminho | O que é |
| --- | --- |
| `index.html` | Estrutura da vitrine de procedimentos e do modal de agendamento |
| `styles.css` | Estilos do site (layout responsivo) |
| `js/data.js` | Catálogo, horários, regras de agendamento e configurações públicas do frontend |
| `js/api.js` | Chamadas ao backend (`/freebusy`, `/book`) e link para o Google Agenda |
| `js/main.js` | Lógica da vitrine, do calendário e do fluxo de agendamento |
| `js/auth.js` | Login opcional com Google (Google Identity Services) |
| `js/state.js`, `js/ui.js` | Estado da página e utilitários de interface (toast) |
| `images/` | Fotos dos procedimentos (JPG original + WebP responsivo) |
| `backend/index.js` | Servidor HTTP: `/freebusy`, `/book`, catálogo, notificações |
| `backend/package.json`, `backend/package-lock.json` | Dependências do backend (instalação reproduzível) |
| `backend/Dockerfile` | Imagem do backend para o Cloud Run |
| `backend/test.js` | Testes do backend (catálogo, horário, conflito, duplicidade, notificações) |
| `tests/frontend-availability.test.mjs` | Testes do frontend (disponibilidade real e conflito) |
| `.github/workflows/test.yml` | CI: executa as duas suítes em PRs e em pushes para `master` |
| `docs/plano-limpeza-css.md` | Plano de limpeza dos overrides duplicados de `styles.css` |

## Execução local

Pré-requisitos: Node.js 20+ (o CI usa Node 22).

```bash
# Frontend (site estático, sem build)
python3 -m http.server 5500
# abrir http://localhost:5500

# Backend
cd backend
npm ci
node index.js
# escuta em http://localhost:8080 (ou na porta de PORT)
```

Para o backend consultar o Google Calendar localmente, use uma conta de
serviço com acesso de leitura/escrita à agenda da profissional e aponte
`GOOGLE_APPLICATION_CREDENTIALS` para o arquivo JSON da chave. **Nunca
commite esse arquivo nem nenhuma chave/token no repositório.** Em
produção (Cloud Run), o backend usa a conta de serviço anexada ao serviço.

Para apontar o frontend local para um backend local, ajuste
`FREEBUSY_API_URL` em `js/data.js` para `http://localhost:8080`
(a origem já está na lista de origens permitidas do backend).

## Testes

Os testes usam autenticação e `fetch` mockados. Não acessam Google
Calendar ou WhatsApp reais e não exigem credenciais. Não criam
agendamento real.

```bash
# Backend: catálogo, expediente, conflito, duplicidade e notificações
cd backend
npm test

# Frontend: disponibilidade real e tratamento de conflito
cd ..
node --test tests/frontend-availability.test.mjs
```

O workflow `.github/workflows/test.yml` executa as duas suítes em pull
requests e em pushes para `master`.

## Configuração do frontend

O frontend não usa variáveis de ambiente; as configurações públicas ficam
em `js/data.js` (`CONFIG`):

| Campo | Finalidade |
| --- | --- |
| `FREEBUSY_API_URL` | URL base do backend (produção: serviço Cloud Run) |
| `GOOGLE_CLIENT_ID` | ID do cliente OAuth do Google Identity Services (login opcional) |
| `PROFESSIONAL_CALENDAR_ID` | ID da agenda da profissional (usado como referência) |
| `STUDIO_NAME`, `STUDIO_ADDRESS` | Nome e endereço exibidos na página |
| `BOOKING_WINDOW_DAYS` | Janela máxima de agendamento em dias corridos (30) |
| `MIN_BOOKING_LEAD_MINUTES` | Antecedência mínima em minutos (60) |
| `PIX_TRANSPARENT_ENABLED` | Pix transparente PagBank na página (#57); `false` por padrão |
| `MERCADOPAGO_PIX_ENABLED` | Pix transparente Mercado Pago na página (#90); `false` por padrão; com os dois Pix ligados, o Mercado Pago tem prioridade na oferta |
| `CARD_TRANSPARENT_ENABLED` | Cartão transparente na página (#58); `false` por padrão |
| `GOOGLE_PAY_ENABLED` | Google Pay na página (#49, slice sandbox); `false` por padrão e fail-closed sem os parâmetros abaixo |
| `GOOGLE_PAY_MERCHANT_ID` / `GOOGLE_PAY_MERCHANT_NAME` | Merchant do Google Pay & Wallet Console; ID vazio por padrão (obrigatório para exibir o botão) |
| `GOOGLE_PAY_GATEWAY` / `GOOGLE_PAY_GATEWAY_MERCHANT_ID` | Parâmetros `PAYMENT_GATEWAY` do PagBank doméstico; gateway `"pagbank"` confirmado na tabela oficial da Google Pay API, `gatewayMerchantId` vazio até confirmação do PagBank (não usar PagSeguro International) |

## Variáveis de ambiente do backend

Configure no serviço Cloud Run (nunca no frontend, nunca no Git).
Nenhuma delas contém segredo neste repositório; os valores reais ficam
só na configuração do serviço.

| Variável | Finalidade | Padrão |
| --- | --- | --- |
| `CALENDAR_ID` | Agenda da profissional no Google Calendar | ID da agenda em `backend/index.js` |
| `STUDIO_ADDRESS` | Endereço do estúdio usado nas notificações | RG Mall - Engenho do Mato, Região Oceânica, Niterói - RJ |
| `PORT` | Porta do servidor | `8080` |
| `ALLOWED_ORIGINS` | Origens extras permitidas no CORS, separadas por vírgula | Origens do GitHub Pages e localhost já incluídas no código |
| `BOOKING_WINDOW_DAYS` | Janela máxima de agendamento em dias corridos | `30` |
| `MIN_BOOKING_LEAD_MINUTES` | Antecedência mínima em minutos | `60` |
| `RATE_LIMIT_FREEBUSY_MAX` | Máximo de consultas `/freebusy` por minuto por IP | `40` |
| `RATE_LIMIT_BOOK_MAX` | Máximo de agendamentos `/book` por minuto por IP | `10` |
| `WHATSAPP_DEFAULT_COUNTRY_CODE` | Código do país para telefones locais | `55` |
| `META_ACCESS_TOKEN` | Token da WhatsApp Cloud API | sem padrão (sem ele, o canal retorna `not_configured`) |
| `META_PHONE_NUMBER_ID` | ID do número remetente | sem padrão |
| `META_PROFESSIONAL_TEMPLATE_NAME` | Nome do template WhatsApp da profissional | `notificacao_profissional` |
| `META_PROFESSIONAL_RECIPIENTS` | Destinatários da profissional, separados por vírgula (só dígitos, com DDI) | `5521974527006,5521973844875` |
| `META_TEMPLATE_LANGUAGE` | Idioma do template | `pt_BR` |
| `META_API_VERSION` | Versão da Graph API | `v27.0` |
| `META_WEBHOOK_VERIFY_TOKEN` | Token de verificação do webhook de entrada (#68), inventado por você e repetido no app da Meta; guarde no Secret Manager | sem padrão (sem ele, o webhook responde 503) |
| `META_APP_SECRET` | App secret do app `beauty amanda` (valida `X-Hub-Signature-256`); guarde no Secret Manager, nunca no Git/chat | sem padrão (sem ele, o webhook responde 503) |
| `META_WEBHOOK_AUTHORIZED_NUMBERS` | Números que podem comandar pelo WhatsApp, separados por vírgula (só dígitos, com DDI); aceita a forma brasileira com ou sem o 9º dígito | sem padrão (obrigatória para o webhook responder; sem ela vale `META_PROFESSIONAL_RECIPIENTS`, e sem as duas ninguém é autorizado) |
| `GOOGLE_APPLICATION_CREDENTIALS` | Caminho do JSON da conta de serviço (só local; no Cloud Run usa a conta anexada) | sem padrão |
| `PAGBANK_ENVIRONMENT` | Ambiente PagBank; só `sandbox` é aceito pelo cliente atual | `sandbox` |
| `PAGBANK_ACCESS_TOKEN` | Token PagBank Sandbox (Secret Manager no Cloud Run) | sem padrão |
| `PAGBANK_PIX_TRANSPARENT_ENABLED` | Habilita os endpoints de Pix transparente (#57) | `false` |
| `PAGBANK_CARD_TRANSPARENT_ENABLED` | Habilita os endpoints de cartão transparente (#58) | `false` |
| `PAGBANK_GOOGLE_PAY_ENABLED` | Habilita os endpoints Google Pay (#49) **somente em sandbox**; em produção responde 403 mesmo ligada | `false` |
| `GOOGLE_PAY_PAYMENT_STORE` | Persistência durável dos pedidos Google Pay; use `firestore` (sem ela, vale `PIX_PAYMENT_STORE`) | sem padrão (Google Pay retorna 503) |
| `FIRESTORE_GOOGLE_PAY_COLLECTION` | Coleção dos pedidos Google Pay | `google_pay_orders` |
| `MERCADOPAGO_PIX_ENABLED` | Habilita os endpoints de Pix Mercado Pago (#90); fail-closed sem ambiente/token | `false` |
| `MERCADOPAGO_ENVIRONMENT` | Ambiente Mercado Pago: `test` ou `production` (obrigatório e explícito) | sem padrão |
| `MERCADOPAGO_TEST_ACCESS_TOKEN` | Access Token de teste da aplicação Checkout Transparente (Secret Manager) | sem padrão |
| `MERCADOPAGO_PRODUCTION_ENABLED` | Habilita produção Mercado Pago, junto com token de produção separado | `false` |
| `MERCADOPAGO_PRODUCTION_ACCESS_TOKEN` | Access Token de produção (Secret Manager; nunca igual ao de teste) | sem padrão |
| `MERCADOPAGO_WEBHOOK_SECRET` | Segredo de assinatura dos webhooks da aplicação (valida `x-signature`); guarde no Secret Manager | sem padrão (sem ele, o webhook só reconfirma na API e nunca confia no payload) |
| `MERCADOPAGO_PIX_PAYMENT_STORE` | Persistência durável dos pedidos Pix Mercado Pago; use `firestore` (sem ela, vale `PIX_PAYMENT_STORE`) | sem padrão (Pix retorna 503) |
| `FIRESTORE_MERCADOPAGO_PIX_COLLECTION` | Coleção dos pedidos Pix Mercado Pago | `mercadopago_pix_orders` (teste) / `mercadopago_pix_orders_production` |
| `CARD_PAYMENT_STORE` | Persistência durável dos pedidos de cartão; use `firestore` (sem ela, vale `PIX_PAYMENT_STORE`) | sem padrão (cartão retorna 503) |
| `FIRESTORE_CARD_COLLECTION` | Coleção dos pedidos de cartão | `card_orders` |
| `PAGBANK_WEBHOOK_URL` | URL pública do webhook enviada como `notification_urls` no pedido Pix | sem padrão |
| `PIX_PAYMENT_STORE` | Persistência durável dos pedidos Pix; use `firestore` | sem padrão (Pix retorna 503) |
| `FIRESTORE_PROJECT_ID` | Projeto do Firestore dos pedidos Pix — **obrigatória e explícita** com `PIX_PAYMENT_STORE=firestore` (o Cloud Run não injeta `GOOGLE_CLOUD_PROJECT` automaticamente; sem ela o Pix responde 503) | sem padrão |
| `FIRESTORE_PIX_COLLECTION` | Coleção dos pedidos Pix | `pix_orders` |
| `CATALOG_STORE` | Catálogo dinâmico (#67): com `FIRESTORE_PROJECT_ID` definido, preços/promoção/disponibilidade vêm da coleção `catalog` do Firestore (seed automático do catálogo atual, cache de 30s, fallback estático se o Firestore cair); use `off`/`static` para desligar | ligado com projeto |
| `FIRESTORE_CATALOG_COLLECTION` | Coleção do catálogo dinâmico | `catalog` |
| `WHATSAPP_COMMAND_STORE` | Estado/auditoria/dedupe dos comandos pelo WhatsApp (#69) no Firestore (coleções `whatsapp_state`, `whatsapp_audit`, `whatsapp_processed`); use `off` para desligar | ligado com `FIRESTORE_PROJECT_ID` |
| `WHATSAPP_COMMAND_MIN_PRICE` / `WHATSAPP_COMMAND_MAX_PRICE` | Limites de preço aceitos por comando (#70) | `30` / `1000` |
| `WHATSAPP_COMMAND_MAX_DISCOUNT_PERCENT` | Desconto máximo aceito por comando (#70) | `60` |
| `WHATSAPP_CHANGE_NOTIFY_NUMBER` | Número do Rafael que recebe aviso quando preço/disponibilidade muda pelo WhatsApp (#76), só dígitos com DDI; sem ela, sem aviso | sem padrão |
| `WHATSAPP_CHANGE_NOTIFY_ENABLED` | Aviso de alteração (#76); use `off` para desligar sem deploy de código | ligado se o número estiver definido |

### Pix transparente (issue #57)

Pagamento antecipado **opcional** dentro da própria página, sem
redirecionamento. A cliente preenche os dados, vê a mensagem de desconto
na revisão e escolhe: **pagar antecipado com Pix** (5% de desconto
calculado no servidor) ou **concluir o agendamento** e pagar o valor
cheio no salão. Clicar em pagar antecipado **confirma o agendamento,
bloqueia a agenda, avisa a profissional e abre o bottom sheet** com QR
Code e copia-e-cola, numa janela de 30 minutos. Se não pagar, o
agendamento continua pelo valor cheio, como não pago, para a profissional
conversar pelo WhatsApp — **nenhum cancelamento é automático**; cancelar
é só manual, na agenda, após conversa. O pedido é registrado de forma
durável (Firestore) com referência idempotente ligada ao evento do
Calendar e estado `awaiting_payment`/`paid_discount`/`unpaid_full_price`;
CPF/e-mail não são persistidos. A confirmação financeira vem do webhook
reconfirmado na API, com polling sanitizado como complemento. Sandbox
primeiro, atrás de flag desligada por padrão nos dois lados
(`PIX_TRANSPARENT_ENABLED` no frontend e
`PAGBANK_PIX_TRANSPARENT_ENABLED` no backend); produção só após a
Etapa B da #51 e autorização explícita.

### Pix Mercado Pago (issue #90)

Mesmo fluxo e regras do Pix PagBank (#57) — bottom sheet com QR e
copia-e-cola, 5% de desconto, janela de 30 minutos, reserva confirmada
ao clicar em pagar antecipado, nunca cancela automaticamente — via
Checkout Transparente / API de Orders do Mercado Pago
(`POST /v1/orders`, `payment_method {id: "pix", type:
"bank_transfer"}`), alternativa enquanto a produção PagBank está
bloqueada (#51). Validado em sandbox em 2026-12-18 (201,
`action_required`/`waiting_transfer`, QR/copia-e-cola na resposta).
Flags desligadas por padrão nos dois lados
(`MERCADOPAGO_PIX_ENABLED` no frontend e no backend); backend
fail-closed sem ambiente explícito (`test`/`production`) e token do
ambiente, e produção exige ainda `MERCADOPAGO_PRODUCTION_ENABLED=true`
com token separado. A `ticket_url` hospedada nunca é exposta: nenhum
redirecionamento para fora da página. Confirmação por webhook com
assinatura `x-signature` validada quando há segredo configurado,
sempre reconfirmada na API, mais polling e reconciliação. Pendências
antes de produção: credenciais de produção no Secret Manager, chave
Pix cadastrada na conta, webhook público configurado na aplicação
(evento Order) com segredo, teste real mínimo e autorização
explícita.

### Cartão transparente (issue #58)

Mesmo fluxo do Pix: pagar antecipado com cartão (crédito ou débito,
**à vista** até a decisão de parcelamento de #43/#50) confirma a
reserva, abre o bottom sheet com formulário na identidade do Atelier e
aplica os mesmos 5% de desconto na janela de 30 minutos. O número,
validade e CVV são criptografados **no navegador** pelo PagBank.js com
a chave pública da conta (`GET /pagbank/sandbox/card/public-key`); só o
texto criptografado vai ao backend, que recusa payload com dado bruto
de cartão e nunca loga nem persiste cartão/CPF/e-mail. Estados:
aprovado (`PAID`), recusado com mensagem amigável e nova tentativa
(referência nova por tentativa, teto de 5) e `IN_ANALYSIS` aguardando
confirmação por webhook reconfirmado/polling — estado de produção, não
simulável no Sandbox, onde os cartões fictícios só aprovam ou recusam.
Débito pode exigir autenticação adicional do emissor em produção; no
Sandbox o comportamento é o mesmo da cobrança comum. Não pagar nunca
cancela: continua pelo valor cheio para conversa no WhatsApp. Sandbox
primeiro, flags desligadas por padrão nos dois lados
(`CARD_TRANSPARENT_ENABLED` e `PAGBANK_CARD_TRANSPARENT_ENABLED`);
produção só após a Etapa B da #51, com chave pública e token próprios.

### Google Pay (issue #49, slice sandbox)

Mesmo fluxo do Pix/cartão: pagar antecipado com Google Pay confirma a
reserva, abre o bottom sheet com o **botão oficial do Google Pay**
(`pay.js`) e aplica os mesmos 5% de desconto à vista na janela de 30
minutos. Neste slice o ambiente do Google Pay é **sempre `TEST`** e o
backend é **fail-closed fora de sandbox**: `PAGBANK_GOOGLE_PAY_ENABLED`
só habilita com `PAGBANK_ENVIRONMENT=sandbox`; em produção os
endpoints respondem 403 mesmo com a flag ligada. O botão só aparece
com flag do frontend ligada, configuração completa
(`GOOGLE_PAY_MERCHANT_ID` e `GOOGLE_PAY_GATEWAY_MERCHANT_ID` em
`js/data.js`, vazios por padrão; `GOOGLE_PAY_GATEWAY` é `"pagbank"`,
confirmado na tabela oficial de gateways da Google Pay API) e
`isReadyToPay` positivo. A credencial que o Google devolve vai uma
única vez ao backend e ao PagBank (objeto `wallet`
`{type: "GOOGLE_PAY", credential}` na API de Pedidos); nunca é
persistida nem logada, e dado bruto de cartão é recusado. Estados:
aprovado (`PAID`), recusado com nova tentativa (referência nova por
tentativa, teto de 5) e `IN_ANALYSIS`/`WAITING` aguardando webhook
reconfirmado/polling/reconciliação. Não pagar nunca cancela: continua
pelo valor cheio para conversa no WhatsApp. Pendências antes de
qualquer produção: confirmar com o PagBank doméstico o
`gatewayMerchantId` da conta e a forma exata do `payment_method`
(o `gateway: "pagbank"` já foi confirmado na tabela oficial do
Google; não usar PagSeguro International, produto diferente), aprovação do
site no Google Pay & Wallet Console e liberação da API de Pedidos em
produção (#51). Apple Pay e Pix por biometria continuam fora deste
slice, na #49.

### Notificação à profissional por WhatsApp

Após criar o evento, o backend envia o template `notificacao_profissional`
(`META_PROFESSIONAL_TEMPLATE_NAME`, aprovado pela Meta) somente para os
números de `META_PROFESSIONAL_RECIPIENTS` — nunca para a cliente, e sem
e-mail de confirmação. Os sete parâmetros do template são: nome da
cliente, procedimento, data, horário, telefone da cliente só com dígitos
(com DDI, para o link `wa.me`), observações do intake (ou
"Sem observações") e a saudação pré-preenchida codificada com
`encodeURIComponent`. O telefone/WhatsApp da cliente é obrigatório no
formulário. Sem `META_ACCESS_TOKEN`/`META_PHONE_NUMBER_ID`, o agendamento
continua sendo registrado e cada destinatário retorna `not_configured` em
`notifications` (números mascarados na resposta). Quando o pagamento
antecipado (Pix, cartão ou Google Pay) é confirmado (`PAID` reconfirmado na API,
via webhook ou polling), o evento do Calendar é atualizado para
**PAGO com desconto** (`paymentState: paid_discount`) e os mesmos
destinatários recebem uma mensagem de acompanhamento "Pagamento
confirmado" com procedimento e valor — uma única vez por reserva
(dedupe durável no registro do pedido), sem CPF/e-mail/telefone da
cliente. Falha nesse aviso gera alerta (#61) e não quebra o pagamento.

### Receber mensagens da profissional pelo WhatsApp (issue #68)

A profissional pode mandar mensagem para o número da Meta e o backend
recebe em `GET/POST /whatsapp/webhook`: verificação por
`hub.challenge`, assinatura `X-Hub-Signature-256` obrigatória, só
números autorizados recebem resposta (terceiros são ignorados),
reentregas são deduplicadas pelo id da mensagem e o registro em log é
sanitizado (número mascarado). A resposta vai como texto livre dentro
da janela de 24h aberta pela mensagem recebida.

**Configuração manual no app da Meta (uma vez, feita pelo Rafael):**

1. No [Meta for Developers](https://developers.facebook.com/apps),
   abra o app `beauty amanda` → **WhatsApp → Configuração** (ou
   **Webhooks**) e edite a URL de callback para
   `https://agendamento-cilios-freebusy-72i374rkrq-rj.a.run.app/whatsapp/webhook`.
2. Invente um token de verificação (texto longo e aleatório), cole no
   campo **Verify token** do painel e guarde o mesmo valor no Cloud
   Run como `META_WEBHOOK_VERIFY_TOKEN` (Secret Manager).
3. Em **Configurações do app → Básico**, copie o **App secret** e
   guarde no Cloud Run como `META_APP_SECRET` (Secret Manager). Não
   cole nenhum dos dois no Git nem no chat.
4. Assine o campo **`messages`** do webhook do WhatsApp e confirme
   que a WABA de teste está assinada no app (WhatsApp → Configuração
   → Webhooks / `subscribed_apps`).
5. Configure no Cloud Run `META_WEBHOOK_AUTHORIZED_NUMBERS` com os
   números da Amanda e do Rafael (só dígitos, com DDI, separados por
   vírgula). Sem essa variável — e sem `META_PROFESSIONAL_RECIPIENTS`
   — ninguém é autorizado e toda mensagem é ignorada.
6. Teste: mande uma mensagem do número do salão ou do Rafael para o
   número da Meta (+1 555-139-9670 no ambiente de teste) e confira a
   resposta "Recebi sua mensagem" e o log sanitizado no Cloud Run.

Sem `META_WEBHOOK_VERIFY_TOKEN`/`META_APP_SECRET` o webhook responde
503 e nada é processado (fail-closed); sem números autorizados
configurados, as mensagens são ignoradas. O agendamento, o catálogo
dinâmico e o Pix não dependem dele.

### Comandos da profissional pelo WhatsApp (issues #69/#70)

Com o webhook ativo, a Amanda altera o site conversando com o número
da Meta, em português simples, sem GitHub nem deploy. Exemplos:
"quais são os preços?", "volume brasileiro agora é 120",
"promoção: russo 150 até domingo", "bloqueia o egípcio por 3 dias"
(acabou o material; volta sozinho), "desbloqueia o fio a fio"
(chegou material), "manutenção do brasileiro 90", "desfaz" e
"ajuda". O parser é determinístico (sem IA externa): pedido ambíguo
gera pergunta de esclarecimento, nunca chute, e **nenhuma alteração
é aplicada sem o "sim"** dela — o sistema responde "Entendi: Volume
Brasileiro de R$ 130 para R$ 120. Confirma? Responda sim ou não" e a
confirmação vence em 10 minutos. Limites configuráveis de preço e
desconto recusam pedido fora do combinado sem aplicar; procedimento
nunca é apagado pelo WhatsApp. Estado da conversa, dedupe persistente
por id de mensagem e auditoria (quem, quando, comando, antes/depois,
número mascarado) ficam no Firestore; a alteração grava no catálogo
dinâmico (#67) e invalida o cache, refletindo no site em até ~60s.
Promoção e bloqueio com prazo vencem sozinhos (preço cheio e
disponibilidade voltam sem ninguém mexer). O texto pronto para a
Amanda salvar no WhatsApp, com exemplos conferidos contra o parser,
está em [`docs/guia-comandos-whatsapp-amanda.md`](docs/guia-comandos-whatsapp-amanda.md)
(issue #75).

Bloqueio de horário/dia (#77): "amanhã não trabalho", "bloqueia dia
25/12", "sexta trabalho até as 15h", "sexta só a partir das 11h",
"bloqueia sexta das 14h às 16h", "sexta não trabalho à tarde",
"próxima sexta não trabalho" (semana seguinte), "tira o bloqueio de
sexta", "desbloqueia dia 25/12" e "quais dias estão bloqueados?",
com a mesma confirmação e auditoria. Frase ambígua esclarece, vários
dias são um de cada vez e período já bloqueado não duplica. Decisão:
o bloqueio vira **evento no Google Calendar**
da profissional (marcado em `extendedProperties`), porque o
`/freebusy` e a checagem de conflito do `/book` já leem o Calendar —
o site para de oferecer o horário sem camada própria para
sincronizar, a Amanda vê o bloqueio na agenda e pode apagar
manualmente, e desfazer/desbloquear apaga o evento. Agendamento já
existente no período é avisado na confirmação e **nunca** cancelado
sozinho. Um dia por comando, até 90 dias para frente, fuso
America/Sao_Paulo, salão 09–19.

## Deploy

### Frontend (GitHub Pages)

O site é publicado a partir da branch `master`, raiz do repositório
(**Settings → Pages → Deploy from a branch**, `master` / root). Cada
merge em `master` é publicado automaticamente.

### Backend (Cloud Run)

Serviço atual (produção): projeto `beauty-amanda-souza`, serviço
`agendamento-cilios-freebusy`, região `southamerica-east1`.

```bash
# Na raiz do repositório, com o gcloud autenticado no projeto
gcloud run deploy agendamento-cilios-freebusy \
  --source backend \
  --region southamerica-east1 \
  --project beauty-amanda-souza
```

Após alterar variáveis de ambiente, faça novo deploy do serviço.
O deploy do backend é um passo separado do merge do PR e precisa de
autorização própria. Não coloque tokens ou chaves em arquivos do
frontend, no Git ou em variáveis públicas do GitHub Pages.

## Manutenção

- O plano de limpeza dos overrides duplicados de `styles.css` está em
  `docs/plano-limpeza-css.md`. Não altere o visual aprovado durante a
  limpeza.
- Os testes das regras críticas de agendamento estão na issue #30 (P0),
  separados desta manutenção.

## Minimização e tratamento do intake

O agendamento pode registrar contexto mínimo para o atendimento: primeira
vez/manutenção, sensibilidade/alergia conhecida por opção fechada, necessidade
de remoção e observações opcionais de até 300 caracteres. Não há campo livre
para alergias, diagnóstico ou histórico médico.

Esses dados têm finalidade exclusiva de preparar o atendimento com a
profissional. A sensibilidade/alergia não é interpretada pelo sistema como
contraindicação nem altera preço ou duração. Dúvidas de segurança devem ser
encaminhadas à profissional. O intake é registrado na descrição do evento da
agenda restrita da profissional e não é salvo no armazenamento local do
navegador.

Conforme a política LGPD operacional do Atelier, os dados de intake devem ser
retidos apenas pelo período necessário ao atendimento e à manutenção do
registro comercial, com revisão periódica e exclusão quando essa finalidade
terminar. Não existe retenção pública ou automática definida neste frontend;
a profissional deve controlar essa retenção diretamente na agenda e nos
processos operacionais do estúdio.
