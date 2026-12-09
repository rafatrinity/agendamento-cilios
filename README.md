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
