# Atelier Cílios — Agendamento

Site de agendamento do Atelier Cílios (lash design), **em produção**. O
frontend é um site estático hospedado no **GitHub Pages**; o backend é um
serviço Node.js sem framework, hospedado no **Cloud Run**
(`southamerica-east1`), que valida o agendamento contra o catálogo
(Firestore, com fallback estático) e a agenda da profissional no Google
Calendar. A profissional é avisada e comanda preços, disponibilidade e
bloqueios pelo **WhatsApp** (Cloud API).

## Estado atual (2026-12-18)

| Área | Estado |
| --- | --- |
| Agendamento | Em produção: disponibilidade real, reserva no Google Calendar, notificação WhatsApp à profissional |
| Pix Mercado Pago (#90) | **Ativo e testado na página em produção**: Checkout Transparente/API de Orders, 5% de desconto no pagamento antecipado, janela de 30 minutos, flags do frontend e do backend ligadas |
| Cartão Mercado Pago (#100) | Implementado **flag desligada** (frontend e backend, Public Key vazia): Brick tokeniza no navegador, crédito/débito à vista; sandbox e produção pendentes de configuração/autorização |
| Google Pay Mercado Pago (#101) | Implementado **flag desligada** (frontend e backend, Public Key/Merchant ID vazios): SDK exibe o botão e gera o token, preço cheio; habilitação comercial, Wallet Console e sandbox pendentes |
| Catálogo e comandos WhatsApp | Em produção: catálogo no Firestore; Amanda altera preços/disponibilidade e bloqueia horários pelo WhatsApp, sempre com confirmação "sim" |

A tag `v1.0.0` marca esta entrada oficial em produção e é criada após os
merges finais desta rodada. Detalhes e pendências de cada pagamento estão
nas seções próprias abaixo — em especial, a validação de assinatura
`x-signature` do webhook Mercado Pago está temporariamente sem segredo
configurado (diagnóstico pendente); o webhook nunca confia no payload e
sempre reconfirma o pedido na API.

## Como funciona

1. O frontend (`index.html` + `styles.css` + `js/`) exibe os procedimentos
   (catálogo dinâmico do Firestore via `GET /catalog`, com fallback para o
   catálogo estático de `js/data.js`) e consulta a disponibilidade real no
   backend (`GET /freebusy`).
2. A cliente escolhe data e horário e, na revisão, decide: **pagar
   antecipado com Pix** (Mercado Pago, 5% de desconto, janela de 30
   minutos) ou **concluir o agendamento** e pagar o valor cheio no salão.
   Nos dois caminhos o backend revalida catálogo, horário, conflito e
   duplicidade no servidor (`POST /book`), cria o evento no Google
   Calendar e a reserva fica confirmada/bloqueada. Não pagar o Pix nunca
   cancela automaticamente: a reserva segue pelo valor cheio para a
   profissional resolver pelo WhatsApp.
3. Depois de criar o evento, o backend avisa a profissional por WhatsApp
   (template `notificacao_profissional`, nunca para a cliente) e informa o
   status por destinatário na resposta, em `notifications`. Se a
   notificação falhar, o agendamento continua registrado; a profissional
   confirma com a cliente pelo link `wa.me` da mensagem. Quando o
   pagamento antecipado cai, uma segunda mensagem WhatsApp avisa a
   profissional para não cobrar de novo.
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
| `backend/index.js` | Servidor HTTP: `/freebusy`, `/book`, `/catalog`, pagamentos, webhooks, notificações, reconciliação |
| `backend/catalog.js` | Catálogo dinâmico no Firestore (seed, cache, fallback estático) |
| `backend/mercadopago.js` | Cliente Mercado Pago: Orders Pix (#90) e cartão (#100), assinatura `x-signature` do webhook |
| `backend/pix-store.js` | Persistência durável dos pedidos de pagamento no Firestore |
| `backend/whatsapp-webhook.js`, `backend/whatsapp-commands.js` | Webhook de entrada (#68) e comandos da profissional (#69/#70/#77) |
| `backend/alerts.js` | Alertas de falha silenciosa (#61) |
| `backend/package.json`, `backend/package-lock.json` | Dependências do backend (instalação reproduzível) |
| `backend/Dockerfile` | Imagem do backend para o Cloud Run |
| `backend/test.js` | Testes do backend (catálogo, horário, conflito, duplicidade, notificações) |
| `tests/frontend-availability.test.mjs` | Testes do frontend (disponibilidade real e conflito) |
| `.github/workflows/test.yml` | CI: executa as duas suítes em PRs e em pushes para `master` |
| `.github/workflows/deploy-backend.yml` | Deploy automático do backend no Cloud Run em push para `master` que toque `backend/**` (testes + smoke check antes) |
| `docs/guia-comandos-whatsapp-amanda.md` | Guia de comandos WhatsApp para a Amanda (#75) |
| `docs/alertas-falhas.md` | Mapa de alertas de falha silenciosa (#61) |
| `docs/plano-limpeza-css.md` | Plano de limpeza dos overrides duplicados de `styles.css` |
| `docs/homologacao.md` | Ambiente de homologação separado (#98): página, deploy e checklist sandbox |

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
| `MERCADOPAGO_PIX_ENABLED` | Pix transparente Mercado Pago na página (#90); **`true` em produção** |
| `MERCADOPAGO_CARD_ENABLED` / `MERCADOPAGO_PUBLIC_KEY` | Cartão transparente Mercado Pago (#100); flag `false` e Public Key vazia por padrão (fail-closed, nenhum botão/SDK) |
| `MERCADOPAGO_GOOGLE_PAY_ENABLED` / `GOOGLE_PAY_MERCHANT_ID` / `GOOGLE_PAY_ENVIRONMENT` | Google Pay via Mercado Pago (#101); flag `false`, Merchant ID vazio e ambiente `TEST` por padrão (fail-closed; `PRODUCTION` exige Merchant ID e site aprovado no Wallet Console) |
| `PIX_DISCOUNT_PERCENT` / `PIX_PAYMENT_WINDOW_MINUTES` | Desconto do pagamento antecipado (5%) e janela de pagamento em minutos (30); o valor cobrado é sempre calculado no servidor |

## Variáveis de ambiente do backend

Configure no serviço Cloud Run (nunca no frontend, nunca no Git).
Nenhuma delas contém segredo neste repositório; os valores reais ficam
só na configuração do serviço. A coluna "Padrão" é o comportamento do
código sem a variável; em produção, as flags do Pix Mercado Pago estão
ligadas (`MERCADOPAGO_PIX_ENABLED`, `MERCADOPAGO_ENVIRONMENT=production`,
`MERCADOPAGO_PRODUCTION_ENABLED` e store Firestore). O Mercado Pago é
o único provedor de pagamento do projeto.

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
| `MERCADOPAGO_PIX_ENABLED` | Habilita os endpoints de Pix Mercado Pago (#90); fail-closed sem ambiente/token | `false` |
| `MERCADOPAGO_CARD_ENABLED` | Habilita os endpoints de cartão Mercado Pago (#100); fail-closed sem ambiente/token/store | `false` |
| `MERCADOPAGO_GOOGLE_PAY_ENABLED` | Habilita os endpoints de Google Pay Mercado Pago (#101); fail-closed sem ambiente/token/store | `false` |
| `MERCADOPAGO_ENVIRONMENT` | Ambiente Mercado Pago: `test` ou `production` (obrigatório e explícito) | sem padrão |
| `MERCADOPAGO_TEST_ACCESS_TOKEN` | Access Token de teste da aplicação Checkout Transparente (Secret Manager) | sem padrão |
| `MERCADOPAGO_PRODUCTION_ENABLED` | Habilita produção Mercado Pago, junto com token de produção separado | `false` |
| `MERCADOPAGO_PRODUCTION_ACCESS_TOKEN` | Access Token de produção (Secret Manager; nunca igual ao de teste) | sem padrão |
| `MERCADOPAGO_WEBHOOK_SECRET` | Segredo de assinatura dos webhooks da aplicação (valida `x-signature`); guarde no Secret Manager. **Em produção está temporariamente sem segredo** (diagnóstico pendente) | sem padrão (sem ele, o webhook só reconfirma na API e nunca confia no payload) |
| `MERCADOPAGO_PIX_PAYMENT_STORE` | Persistência durável dos pedidos Pix Mercado Pago; use `firestore` | sem padrão (Pix retorna 503) |
| `FIRESTORE_MERCADOPAGO_PIX_COLLECTION` | Coleção dos pedidos Pix Mercado Pago | `mercadopago_pix_orders` (teste) / `mercadopago_pix_orders_production` |
| `MERCADOPAGO_CARD_PAYMENT_STORE` | Persistência durável dos pedidos de cartão Mercado Pago; use `firestore` | sem padrão (cartão retorna 503) |
| `FIRESTORE_MERCADOPAGO_CARD_COLLECTION` | Coleção dos pedidos de cartão Mercado Pago | `mercadopago_card_orders` (teste) / `mercadopago_card_orders_production` |
| `MERCADOPAGO_GOOGLE_PAY_PAYMENT_STORE` | Persistência durável dos pedidos Google Pay Mercado Pago; use `firestore` | sem padrão (Google Pay retorna 503) |
| `FIRESTORE_MERCADOPAGO_GOOGLE_PAY_COLLECTION` | Coleção dos pedidos Google Pay Mercado Pago | `mercadopago_google_pay_orders` (teste) / `mercadopago_google_pay_orders_production` |
| `FIRESTORE_PROJECT_ID` | Projeto do Firestore — **obrigatória e explícita** com `MERCADOPAGO_PIX_PAYMENT_STORE=firestore` (o Cloud Run não injeta `GOOGLE_CLOUD_PROJECT` automaticamente; sem ela o Pix responde 503) | sem padrão |
| `CATALOG_STORE` | Catálogo dinâmico (#67): com `FIRESTORE_PROJECT_ID` definido, preços/promoção/disponibilidade vêm da coleção `catalog` do Firestore (seed automático do catálogo atual, cache de 30s, fallback estático se o Firestore cair); use `off`/`static` para desligar | ligado com projeto |
| `FIRESTORE_CATALOG_COLLECTION` | Coleção do catálogo dinâmico | `catalog` |
| `WHATSAPP_COMMAND_STORE` | Estado/auditoria/dedupe dos comandos pelo WhatsApp (#69) no Firestore (coleções `whatsapp_state`, `whatsapp_audit`, `whatsapp_processed`); use `off` para desligar | ligado com `FIRESTORE_PROJECT_ID` |
| `WHATSAPP_COMMAND_MIN_PRICE` / `WHATSAPP_COMMAND_MAX_PRICE` | Limites de preço aceitos por comando (#70) | `30` / `1000` |
| `WHATSAPP_COMMAND_MAX_DISCOUNT_PERCENT` | Desconto máximo aceito por comando (#70) | `60` |
| `WHATSAPP_CHANGE_NOTIFY_NUMBER` | Número do Rafael que recebe aviso quando preço/disponibilidade muda pelo WhatsApp (#76), só dígitos com DDI; sem ela, sem aviso | sem padrão |
| `WHATSAPP_CHANGE_NOTIFY_ENABLED` | Aviso de alteração (#76); use `off` para desligar sem deploy de código | ligado se o número estiver definido |
| `ALERT_WHATSAPP_NUMBER` | Número que recebe alertas de falha silenciosa (#61), só dígitos com DDI; sem ela, vale `WHATSAPP_CHANGE_NOTIFY_NUMBER` | sem padrão |
| `ALERT_WHATSAPP_ENABLED` | Alertas de falha (#61); use `off` para desligar | ligado se houver número |
| `ALERT_COOLDOWN_MINUTES` | Intervalo mínimo entre alertas repetidos do mesmo tipo (#61) | `15` |
| `PAYMENT_RECONCILE_SECRET` | Segredo do `POST /internal/reconcile-payments` (Cloud Scheduler reconfirma pagamentos pendentes na API); guarde no Secret Manager | sem padrão (sem ele, o endpoint responde 503) |

### Pix Mercado Pago (issue #90) — ativo em produção

> Estado: **ativo e testado na página em produção** (2026-12-18), com
> flags ligadas nos dois lados (`MERCADOPAGO_PIX_ENABLED` no frontend e
> no backend, ambiente `production` com token próprio no Secret
> Manager e store Firestore). É o único meio de pagamento antecipado
> do projeto.

Pagamento antecipado **opcional** dentro da própria página, sem
redirecionamento: bottom sheet com QR e
copia-e-cola, 5% de desconto calculado no servidor, janela de 30
minutos (a ordem nasce com `expiration_time: "PT30M"`), reserva
confirmada/bloqueada ao clicar em pagar antecipado, nunca cancela
automaticamente; sem pagamento, segue pelo valor cheio para conversa
no WhatsApp — via Checkout Transparente / API de Orders do Mercado
Pago (`POST /v1/orders`, `payment_method {id: "pix", type:
"bank_transfer"}`). A `ticket_url` hospedada nunca é exposta: nenhum
redirecionamento para fora da página. O backend é fail-closed sem
ambiente explícito (`test`/`production`) e token do ambiente, e
produção exige ainda `MERCADOPAGO_PRODUCTION_ENABLED=true` com token
separado do de teste.

Confirmação financeira por webhook (evento Order, configurado na
aplicação) **sempre reconfirmada na API**, mais polling sanitizado e
reconciliação periódica; ao cair o pagamento, o evento do Calendar
vira **PAGO com desconto** e a profissional recebe a segunda mensagem
WhatsApp. Pendência conhecida: a validação de assinatura
`x-signature` está temporariamente sem segredo configurado
(`MERCADOPAGO_WEBHOOK_SECRET` vazio, diagnóstico pendente) — nesse
estado o webhook não confia em nada do payload e só usa a notificação
como gatilho para reconfirmar o pedido na API.

### Cartão Mercado Pago (issue #100) — flag desligada

Crédito/débito transparente na própria página via Checkout
Transparente/API de Orders, **desligado por padrão** nos dois lados
(`MERCADOPAGO_CARD_ENABLED` no frontend e no backend, Public Key
vazia no frontend = nenhum botão e nenhum SDK carregado). O Card
Payment Brick oficial tokeniza o cartão no navegador (campos PCI do
SDK): número, validade e CVV nunca chegam ao nosso backend, que
recebe só o token de uso único e cria a order com
`payment_method {id: bandeira, type: credit_card|debit_card, token,
installments: 1}` — à vista até decisão de parcelamento (#43/#50).
Preço cheio calculado no servidor (**o desconto de 5% vale só no
Pix**), janela de 30 minutos, reserva confirmada ao clicar em pagar antecipado,
nunca cancela automaticamente, anti-dupla-cobrança com o Pix, teto
de 5 tentativas após recusa (referência nova por tentativa),
confirmação por webhook reconfirmado na API + polling + reconciliação
(inclusive estado em análise), segunda mensagem WhatsApp e Calendar
PAGO na confirmação. E-mail/CPF só em memória da página e na chamada
ao Mercado Pago; nunca persistidos/logados. Para ativar: configurar
Public Key (teste, depois produção), `MERCADOPAGO_CARD_PAYMENT_STORE=firestore`,
testar no sandbox com cartões de teste e só então, com autorização
explícita, teste real mínimo em produção.

### Google Pay via Mercado Pago (issue #101) — flag desligada

Google Pay dentro da própria página via SDK JS do Mercado Pago,
**desligado por padrão** nos dois lados
(`MERCADOPAGO_GOOGLE_PAY_ENABLED` no frontend e no backend, Public
Key e Merchant ID vazios no frontend = nenhum botão e nenhum SDK
carregado; ambiente `TEST`). O SDK verifica a carteira, exibe o
botão oficial e gera um token Mercado Pago a partir dos dados
protegidos do Google Pay — `gateway`/`gatewayMerchantId` são
configurados automaticamente pelo SDK — e o backend cria a order na
API de Orders com esse token (crédito Visa/Mastercard à vista).
**Preço cheio calculado no servidor (o desconto de 5% vale só no
Pix)**, janela de 30 minutos, reserva confirmada ao clicar em pagar
antecipado, nunca cancela automaticamente, anti-dupla-cobrança com
Pix e cartão, teto de 5 tentativas após recusa, confirmação por
webhook reconfirmado na API + polling + reconciliação, segunda
mensagem WhatsApp e Calendar PAGO na confirmação. Token/credencial
nunca persistidos/logados; e-mail/CPF só em memória da página e na
chamada ao Mercado Pago.

Pendências antes de ligar: habilitação comercial da conta para
Google Pay no Mercado Pago, Public Key (teste, depois produção),
`MERCADOPAGO_GOOGLE_PAY_PAYMENT_STORE=firestore`, confirmar no
sandbox a forma exata do callback do SDK e do `payment_method`,
aprovação do site no Google Pay & Wallet Console com Merchant ID
(ambiente `PRODUCTION`) e, com autorização explícita, teste real
mínimo em produção.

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
antecipado no Pix é confirmado (`PAID` reconfirmado na API,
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

O deploy é **automático**: push/merge em `master` que toque
`backend/**` dispara `.github/workflows/deploy-backend.yml`, que roda
os testes do backend, faz o deploy no Cloud Run (Workload Identity
Federation, sem chave no repositório) e um smoke check em
`GET /freebusy`. Ou seja, mergear PR que mexe no backend **é** publicar
em produção — a autorização do merge é a autorização do deploy.
Merge só de frontend/docs não redeploya o backend.

Deploy manual (exceção, ex.: redeploy sem mudança de código):

```bash
# Na raiz do repositório, com o gcloud autenticado no projeto
gcloud run deploy agendamento-cilios-freebusy \
  --source backend \
  --region southamerica-east1 \
  --project beauty-amanda-souza
```

Após alterar variáveis de ambiente ou segredos, é preciso uma nova
revisão do serviço para valerem (novo deploy ou atualização da
configuração no Cloud Run). Não coloque tokens ou chaves em arquivos
do frontend, no Git ou em variáveis públicas do GitHub Pages.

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
