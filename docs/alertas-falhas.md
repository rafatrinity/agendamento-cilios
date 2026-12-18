# Alertas de falha silenciosa e retentativa (issue #61)

## Mapa de pontos críticos

| Ponto | Falha | Era silenciosa? | Agora |
|---|---|---|---|
| Notificação WhatsApp à profissional após criar evento | Meta fora do ar, token expirado, template recusado | **Sim** — evento existia, ninguém era avisado | Retry curto em falha transitória + alerta `whatsapp_notification_failed` |
| Criação de evento no Calendar (`POST /book`) | API do Google 5xx/403 | Não — cliente via erro | Alerta `calendar_create_failed` (conflito 409/412 não alerta) |
| Consulta freeBusy | API do Google 5xx/403 | Não — site mostrava erro | Retry curto (leitura idempotente) + alerta `calendar_freebusy_failed` |
| Webhook Mercado Pago (reconfirmar pedido / atualizar registro Pix) | API Mercado Pago fora, Firestore fora | Parcial — Pix pago podia não refletir | Alerta `mercadopago_webhook_failed`; reentrega do Mercado Pago + reconfirmação na API já são o retry natural |
| Criação de cobrança de cartão | Mercado Pago 5xx | Não — cliente via mensagem e reserva seguia válida | Alerta `mercadopago_card_create_failed` só em erro de servidor |
| Criação de cobrança Google Pay | Mercado Pago 5xx | Não — cliente via mensagem e reserva seguia válida | Alerta `mercadopago_google_pay_create_failed` só em erro de servidor |
| Criação de cobrança Pix | Mercado Pago 5xx | Não — cliente via mensagem e reserva seguia válida | Alerta `mercadopago_pix_create_failed` só em erro de servidor |
| Erro interno no `/book` | bug/exceção | Não | Alerta `booking_internal_error` |
| Catálogo dinâmico indisponível | Firestore fora | Degrada para fallback estático com log | Sem alerta WhatsApp (site continua vendendo); log existente basta nesta escala |

## Como o alerta funciona (`backend/alerts.js`)

1. **Log estruturado sempre**: JSON com `severity:"ERROR"`, `alert:true`,
   `alertType` e status/código sanitizados. Nenhum dado de cliente
   (nome, telefone, e-mail, CPF, observações) entra no alerta — só
   whitelist de campos numéricos/componente.
2. **WhatsApp opcional**: texto livre para `ALERT_WHATSAPP_NUMBER` ou,
   na falta, `WHATSAPP_CHANGE_NOTIFY_NUMBER` (o mesmo do aviso de
   alteração #76, já configurado). Desligar: `ALERT_WHATSAPP_ENABLED=off`.
   ⚠️ Texto livre só é entregue dentro da **janela de 24h** da Meta
   desde a última mensagem daquele número para o número do Atelier.
   Fora da janela, o envio falha (logado) e resta o log/alerta do GCP.
3. **Anti-spam**: cooldown por tipo de falha (padrão 15 min,
   `ALERT_COOLDOWN_MINUTES`), teto de 20 alertas WhatsApp/dia em
   memória, ocorrências suprimidas contadas no próximo alerta.
4. **Isolamento**: falha ao alertar nunca quebra agendamento,
   notificação ou webhook (`report()` não lança).

## Retentativa: onde sim, onde não

- **Sim** (idempotente ou duplicar é inofensivo): leitura freeBusy e
  envio da notificação à profissional — 2 tentativas, backoff curto,
  só em rede/408/429/5xx. Erro 4xx (token, template) não repete.
- **Não**: criação de evento no Calendar e de pedido Pix. Sem chave
  idempotente aceita pelo outro lado, repetir após timeout pode
  duplicar evento/cobrança. A proteção existente continua: `requestId`
  + `requestHash` deduplicam o `/book` no servidor, e `referenceId`
  determinístico deduplica o Pix. Se um dia o Calendar aceitar ID de
  evento determinístico derivado do `requestId`, o retry de criação
  vira seguro — fica como evolução, não agora.

## Fallback operacional (todas as retentativas falharam)

- **Notificação falhou, evento existe**: o alerta manda conferir a
  agenda. O evento no Calendar tem todos os dados da cliente; a
  profissional confirma pelo WhatsApp normalmente. Nada se perde.
- **Evento não criou**: a cliente vê erro e pode tentar de novo; o
  `requestId` impede duplicar se a primeira tentativa tiver criado.
- **Webhook Pix falhou**: o estado é sempre reconfirmado na API do
  Mercado Pago na consulta de status e na reconciliação periódica;
  pagamento não se perde, no máximo demora a refletir. Nunca cancelar
  agendamento por isso.

## Alerta no GCP (recomendado, passo manual)

O log estruturado permite alerta mesmo fora da janela de 24h do
WhatsApp. Criar uma vez (requer e-mail de notificação confirmado):

```sh
# Canal de e-mail (trocar pelo e-mail do Rafael)
gcloud alpha monitoring channels create --project=beauty-amanda-souza \
  --display-name="Rafael e-mail" --type=email \
  --channel-labels=email_address=SEU_EMAIL

# Política: qualquer log com alert=true no serviço
gcloud alpha monitoring policies create --project=beauty-amanda-souza \
  --display-name="Atelier: falha silenciosa (alertType)" \
  --condition-display-name="log alert=true" \
  --condition-filter='resource.type="cloud_run_revision" AND jsonPayload.alert=true' \
  --notification-channels=CHANNEL_ID
```

Este passo **não** foi executado automaticamente: criar canal/política
de monitoramento é mudança de infraestrutura e pede confirmação do
Rafael (e o e-mail dele). O cooldown do código já limita o volume;
a política pode ainda agrupar por `jsonPayload.alertType`.
