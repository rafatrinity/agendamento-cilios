# PagBank Etapa B — produção Pix + cartão (issue #51)

Conta aprovada em 2026-12-15 (informado pelo Rafael). Este documento é o
checklist de ativação. **Nada aqui liga cobrança real sozinho**: produção
exige três chaves simultâneas no backend, todas desligadas por padrão.

## Como o código decide o ambiente (fail-closed)

| Variável | Sandbox (padrão) | Produção |
| --- | --- | --- |
| `PAGBANK_ENVIRONMENT` | `sandbox` (ou ausente) | `production` |
| `PAGBANK_PRODUCTION_ENABLED` | ignorada | precisa ser `true` |
| Token | `PAGBANK_ACCESS_TOKEN` (Secret Manager `pagbank-sandbox-token`) | `PAGBANK_PRODUCTION_ACCESS_TOKEN` (secret separado, ex.: `pagbank-production-token`) |
| URL base | `https://sandbox.api.pagseguro.com` | `https://api.pagseguro.com` |
| Flags de método | `PAGBANK_PIX_TRANSPARENT_ENABLED` / `PAGBANK_CARD_TRANSPARENT_ENABLED` | idem, desligadas por padrão |
| Coleções Firestore | `pix_orders` / `card_orders` | `pix_orders_production` / `card_orders_production` (padrão por ambiente) |

Sem qualquer chave, o cliente fica desconfigurado e as rotas de cobrança
respondem como não habilitadas. Token de produção igual ao de sandbox é
recusado (credencial trocada). Rotas canônicas: `/pagbank/status`,
`/pagbank/webhook`, `/pagbank/pix/orders`, `/pagbank/card/orders`,
`/pagbank/card/public-key`. O prefixo antigo `/pagbank/sandbox/...` só é
aceito como alias no próprio sandbox; em produção responde 404.
As coleções Firestore de pagamento são distintas por ambiente por padrão
(ver tabela) e cada registro grava o campo `environment`; os overrides
`FIRESTORE_PIX_COLLECTION`/`FIRESTORE_CARD_COLLECTION` continuam
existindo, mas em produção nunca devem apontar para as coleções do
sandbox. Ao trocar de ambiente, a reconciliação passa a varrer só a
coleção do ambiente ativo — resolver pedidos pendentes do sandbox antes
da troca. Logs identificam o ambiente (`PagBank (production)`), sem
"Sandbox" fixo. Webhook em produção exige `x-authenticity-token`
válido; a tolerância a assinatura ausente vale só no sandbox. A chave
pública do cartão vem da conta do ambiente ativo (`GET /public-keys/card`),
então produção usa automaticamente a chave de produção.

## Checklist — só o Rafael pode fazer

1. [ ] Confirmar homologação/liberação da API de Pedidos em produção
       (conta aprovada ≠ API liberada; se a API responder 403/whitelist,
       pedir liberação ao PagBank, sem contornar).
2. [ ] Confirmar conta de destino ativa com Pix habilitado para QR pela API.
3. [ ] Gerar o token de produção em **Vendas → Integrações** no PagBank
       (gerar um novo invalida o anterior) e entregar **pelo fluxo seguro**
       para gravar no Secret Manager como `pagbank-production-token`.
       Nunca colar o token em chat, issue, PR ou log.
4. [ ] Autorizar explicitamente o teste real mínimo e o valor.

## Checklist — ativação controlada (Muse, após o item 3)

1. [ ] `secretAccessor` do novo secret para a service account do Cloud Run
       e `PAGBANK_PRODUCTION_ACCESS_TOKEN` por referência ao secret.
2. [ ] `PAGBANK_WEBHOOK_URL=https://agendamento-cilios-freebusy-72i374rkrq-rj.a.run.app/pagbank/webhook`
       (notification_urls dos pedidos; conferir também no painel, se houver).
3. [ ] Janela de teste: `PAGBANK_ENVIRONMENT=production`,
       `PAGBANK_PRODUCTION_ENABLED=true`, só a flag do método em teste.
       Conferir que `FIRESTORE_PIX_COLLECTION`/`FIRESTORE_CARD_COLLECTION`
       não estão setadas para as coleções do sandbox (sem override, o
       padrão de produção já é `*_production`).
4. [ ] `GET /pagbank/status` → `environment: production`, `authenticated: true`
       (leitura inofensiva, sem cobrança).
5. [ ] Teste real mínimo autorizado: Pix R$ 1,00 (ou mínimo técnico) pago
       de conta de origem diferente da conta PagBank de destino, referência
       de teste, sem dado de cliente; conferir débito na origem, crédito no
       PagBank, status na API e webhook processado uma única vez.
6. [ ] Cartão real mínimo autorizado (valor e cartão do Rafael), conferir
       aprovação/`IN_ANALYSIS`, webhook e follow-up pago no WhatsApp/Calendar.
7. [ ] Estorno do teste real pela API/painel e conferência do crédito de volta
       (estorno não era simulável no sandbox — código 40008).
8. [ ] Encerrar a janela: flags de método desligadas; decidir com o Rafael
       se produção fica armada (`ENVIRONMENT=production` + flags off) ou
       volta para sandbox até o lançamento para clientes.
9. [ ] Registrar evidências sem segredo/CPF/chave Pix completa na issue #51
       e fechar #51/#57; #58 produção segue o mesmo roteiro.

## Cuidados

- Não habilitar pagamento real para clientes como consequência do teste.
- Conferir tarifa efetivamente aplicada no extrato; não afirmar isenção.
- QR Pix é de uso único; não reutilizar após pagamento.
- Rotação do token de produção: novo secret version + redeploy; gerar token
  novo no PagBank invalida o anterior na hora.
