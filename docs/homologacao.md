# Homologação (#98) — ambiente de testes separado

Objetivo: testar cartão (e Pix) Mercado Pago em sandbox sem pausar o
Pix de produção e sem expor botão de teste a clientes.

## Desenho

- **Página:** `homologacao.html`, gerada de `index.html` por
  `node scripts/build-homologacao.mjs` (rode após mudar o index; há
  teste de sincronia). Banner "HOMOLOGAÇÃO — pagamentos de teste",
  `noindex`, sem canonical/OG.
- **Config:** só nessa página, `js/data.js` aplica
  `applyHomologationConfig`: `MERCADOPAGO_CARD_ENABLED=true`, Pix
  ligado, Google Pay desligado. Backend e Public Key de teste vêm da
  query e ficam na sessão:
  `homologacao.html?api=https://<serviço>.run.app&pk=APP_USR-<uuid>`
  Validação fail-closed: `api` precisa ser o host do serviço
  `agendamento-cilios-homologacao` em `run.app` (a URL de produção e
  qualquer outro serviço são recusados, e valor inválido limpa a
  sessão) e `pk` precisa ser `TEST-...` ou `APP_USR-<uuid>`
  (formato real da Public Key de teste da aplicação, confirmado no
  painel em ambiente Teste); sem isso,
  `FREEBUSY_API_URL` fica vazio (nunca cai no backend de produção) e
  o cartão fica sem Public Key (botão não aparece).
- **Backend:** serviço Cloud Run separado
  `agendamento-cilios-homologacao`, mesmo código/imagem do backend.
- **Produção intocada:** flags e config de `index.html`/`js/data.js`
  não mudam.

## Isolamento (mínimo seguro)

| Peça | Homologação |
| --- | --- |
| Mercado Pago | `MERCADOPAGO_ENVIRONMENT=test`, token de teste; em homologação o backend recusa `MERCADOPAGO_ENVIRONMENT=production` ou `MERCADOPAGO_PRODUCTION_ENABLED=true` (todos os métodos desligam) |
| Stores Firestore | coleções sem sufixo `_production` (já separadas por ambiente no código) |
| Calendar | `CALENDAR_ID` de um calendário de teste **obrigatório**: com `APP_ENVIRONMENT=homologacao` não há fallback para o Calendar real; sem teste válido, `/book`, `/freebusy`, bloqueios de agenda e confirmações respondem 503 |
| Identificação | mensagens WhatsApp e título/descrição do evento no Calendar prefixados com `[HOMOLOGAÇÃO] ` (produção sem mudança de texto) |
| WhatsApp | sem `META_ACCESS_TOKEN`/`META_PHONE_NUMBER_ID` nada é enviado; destinatários padrão desligados em homologação. Para validar as 2 mensagens, configurar token + número de teste e `META_PROFESSIONAL_RECIPIENTS` só com o número do Rafael |
| Catálogo | `CATALOG_STORE=static` (não lê/escreve o catálogo real) |
| Alertas | `ALERT_WHATSAPP_ENABLED=off` |
| Webhook MP | configurar na aba **Teste** do painel apontando para `https://<serviço>/mercadopago/webhook`, evento Order |

Pré-requisitos manuais: criar calendário de teste e compartilhar com
a service account do Cloud Run
`beauty-amanda-souza@beauty-amanda-souza.iam.gserviceaccount.com`
(a mesma do serviço de produção, conferida via `gcloud run services
describe`; permissão de edição); Public Key de
teste da aplicação; Access Token de teste no Secret Manager
(`mercadopago-test-access-token`, entrada oculta).

## Roteiro de deploy (não executado neste PR)

```bash
# 1. Segredo (entrada oculta, nunca colar o token em chat/log)
printf %s "$TOKEN_TESTE" | gcloud secrets create mercadopago-test-access-token \
  --project=beauty-amanda-souza --data-file=-
gcloud secrets add-iam-policy-binding mercadopago-test-access-token \
  --project=beauty-amanda-souza \
  --member=serviceAccount:beauty-amanda-souza@beauty-amanda-souza.iam.gserviceaccount.com \
  --role=roles/secretmanager.secretAccessor

# 2. Serviço separado, mesmo backend
gcloud run deploy agendamento-cilios-homologacao \
  --project=beauty-amanda-souza --region=southamerica-east1 \
  --source=backend --allow-unauthenticated \
  --service-account=beauty-amanda-souza@beauty-amanda-souza.iam.gserviceaccount.com \
  --set-env-vars=APP_ENVIRONMENT=homologacao,MERCADOPAGO_ENVIRONMENT=test,MERCADOPAGO_PIX_ENABLED=true,MERCADOPAGO_CARD_ENABLED=true,MERCADOPAGO_GOOGLE_PAY_ENABLED=false,MERCADOPAGO_PIX_PAYMENT_STORE=firestore,MERCADOPAGO_CARD_PAYMENT_STORE=firestore,FIRESTORE_PROJECT_ID=beauty-amanda-souza,CATALOG_STORE=static,ALERT_WHATSAPP_ENABLED=off,CALENDAR_ID=<calendario-de-teste> \
  --set-secrets=MERCADOPAGO_TEST_ACCESS_TOKEN=mercadopago-test-access-token:latest

# 3. Abrir a página com a URL do serviço e a Public Key de teste
# https://rafatrinity.github.io/agendamento-cilios/homologacao.html?api=https://<serviço>.run.app&pk=APP_USR-<uuid>
```

Rollback: apagar o serviço de homologação; produção não é afetada.

## Checklist de teste sandbox do cartão

Cartões de teste oficiais (Checkout API/Orders, Brasil):
Mastercard crédito `5480 8328 0103 3311`, Visa crédito
`4235 6477 2802 5682`, Amex `3753 651535 56885` (CVV 1234), Elo
débito `5067 7667 8388 8311`; CVV 123, validade 11/30. O resultado é
definido pelo **nome do titular**: `APRO` aprovado (CPF
12345678909), `OTHE` recusado (CPF 12345678909), `CONT` pendente,
`FUND` sem saldo, `SECU` CVV inválido.

- [ ] Página abre com banner de homologação e botão de cartão
      (preço cheio, sem desconto; 5% só no Pix)
- [ ] Brick carrega e tokeniza; confirmar no payload que
      `paymentTypeId` vem `credit_card`/`debit_card`
- [ ] `APRO`: sucesso na tela, evento só no Calendar de teste,
      WhatsApp (se configurado) só para o Rafael, 2ª mensagem sem
      desconto
- [ ] `OTHE`: recusa com "tentar outro cartão", reserva mantida,
      sem cancelamento automático; retry aprova com `APRO`
- [ ] `CONT`: estado em análise com polling, reabertura do sheet
      restaura o estado sem redigitar cartão
- [ ] Webhook de teste recebido (log 200) ou reconciliação fecha o
      ciclo; status desconhecido nunca vira pago
- [ ] Pix sandbox continua gerando QR com 5% e janela de 30 min
- [ ] Nada chegou no WhatsApp da Amanda nem no Calendar real
