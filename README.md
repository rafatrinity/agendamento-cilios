# Atelier Cílios — Agendamento Sincronizado com Google Agenda

Projeto web estático (HTML + CSS + JS) pronto para hospedagem no **GitHub Pages** ou **Google Cloud (Cloud Run / Firebase Hosting)**.

## Estrutura de Arquivos

- `index.html`: Estrutura da vitrine de procedimentos e modal de agendamento.
- `styles.css`: Layout responsivo em estilo loja virtual.
- `app.js`: Lógica de horários, validação de nome/telefone e integração com Google Identity Services + Google Calendar API v3.
- `images/`: Imagens padronizadas dos procedimentos (`fio-a-fio-classico.jpg`, `volume-brasileiro.jpg`, `volume-egipcio.jpg`, `volume-russo.jpg`).

## Como ativar o Google Agenda real antes de publicar

1. Acesse o **Google Cloud Console** e crie um projeto.
2. Ative a **Google Calendar API**.
3. Em **APIs e Serviços → Credenciais**, crie um **ID do cliente OAuth 2.0 (Aplicativo da Web)**.
4. Adicione sua URL de produção (ex.: `https://seu-usuario.github.io`) em **Origens JavaScript autorizadas**.
5. Abra `app.js` e preencha no objeto `CONFIG`:
   - `GOOGLE_CLIENT_ID`: o ID OAuth gerado.
   - `PROFESSIONAL_CALENDAR_ID`: o e-mail/ID da agenda fixa da profissional.

## Publicando no GitHub Pages

```bash
git init
git add .
git commit -m "Página de agendamento Atelier Cílios"
git branch -M main
git remote add origin https://github.com/SEU_USUARIO/SEU_REPOSITORIO.git
git push -u origin main
```

Depois, ative **Settings → Pages → Deploy from a branch (`main` / root)**.


## Confirmações automáticas por WhatsApp e e-mail

O endpoint `POST /book` aceita `notificationPreference` (`whatsapp`, `email` ou `both`) e `clientEmail`. O evento é criado no Google Agenda; em seguida, o backend tenta enviar as notificações selecionadas. A resposta informa o status individual em `notifications`.

Configure os seguintes segredos/variáveis no serviço Cloud Run (nunca no frontend):

| Variável | Finalidade |
| --- | --- |
| `META_ACCESS_TOKEN` | Token de acesso da WhatsApp Cloud API |
| `META_PHONE_NUMBER_ID` | ID do número remetente |
| `META_TEMPLATE_NAME` | Nome do template aprovado (ex.: `confirmacao_cilios`) |
| `META_TEMPLATE_LANGUAGE` | Idioma do template (padrão `pt_BR`) |
| `META_API_VERSION` | Versão da Graph API (padrão `v27.0`) |
| `WHATSAPP_DEFAULT_COUNTRY_CODE` | Código do país para telefones locais (padrão `55`) |
| `RESEND_API_KEY` | Chave da API Resend |
| `EMAIL_FROM` | Remetente verificado no Resend, por exemplo `Atelier Cílios <agendamentos@seudominio.com>` |
| `BOOKING_WINDOW_DAYS` | Janela máxima de agendamento em dias corridos (padrão `30`) |
| `MIN_BOOKING_LEAD_MINUTES` | Antecedência mínima em minutos (padrão `60`) |

O template WhatsApp deve ser aprovado pela Meta e conter cinco parâmetros de corpo, nesta ordem: nome da cliente, procedimento, data, horário e endereço do estúdio. O domínio usado em `EMAIL_FROM` precisa estar validado no Resend. Sem as credenciais, o agendamento continua sendo registrado, mas o backend devolve `not_configured` para o canal correspondente.

Após configurar as variáveis, faça novo deploy do serviço Cloud Run. Não coloque tokens ou chaves em arquivos do frontend, no Git ou em variáveis públicas do GitHub Pages.

## Testes automatizados

Os testes das regras críticas usam autenticação e `fetch` mockados. Eles não acessam Google Calendar, WhatsApp ou e-mail reais e não exigem credenciais.

```bash
# Backend: catálogo, expediente, conflito, duplicidade e notificações
cd backend
npm test

# Frontend: disponibilidade real e tratamento de conflito
cd ..
node --test tests/frontend-availability.test.mjs
```

O workflow `.github/workflows/test.yml` executa as duas suítes em pull requests e em pushes para `master`.
