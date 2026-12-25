# Testes E2E do frontend

Os smoke tests usam Playwright com Chromium e servem o frontend estático localmente.

## Preparação

Na raiz do repositório:

```bash
npm ci
npx playwright install chromium
```

## Execução

```bash
npm run test:e2e
```

Para abrir o runner interativo:

```bash
npm run test:e2e:ui
```

O Playwright inicia automaticamente `scripts/serve-static.mjs` em
`http://127.0.0.1:4173`. Não é necessário iniciar um servidor separado.

## Isolamento

- Chamadas de catálogo e disponibilidade ao endpoint de backend são interceptadas e respondidas por fixtures vazias/determinísticas.
- Chamadas de agendamento e de criação/consulta de pagamentos nunca chegam ao backend: são respondidas localmente com erro.
- Google Identity, fontes e SDKs externos recebem respostas inertes; nenhum SDK de pagamento é executado.
- Os smoke tests usam relógio fixo em horário comercial de São Paulo, evitando dependência da hora real do runner. No total são 24 casos em dois arquivos.
- A suíte cobre loading, erro/retry e dia sem horários, além da seleção de horário.
- Um `afterEach` comum verifica erros JavaScript, falhas de assets locais e requisições inseguras ao backend em todos os cenários.
- O fluxo de agendamento cobre data, cuidados, contato, validação, resumo e retorno entre etapas.
- Os cenários de teclado verificam foco visível, contenção de foco no modal e restauração de foco nos sheets.
- `procedure-details-modal.spec.js` cobre o modal de procedimento e a waitlist por comportamento (abrir/fechar por botão, backdrop e Escape, swipe curto/longo com parallax e reset, reabertura durante o fechamento, `prefers-reduced-motion` e cascata CSS por estilos computados), em viewport mobile com toque e desktop. É a substituição das asserções textuais removidas na issue #227; a auditoria completa está em `docs/auditoria-testes-regex-227.md`.
- O isolamento de serviços externos é compartilhado pelos dois arquivos via `tests/e2e/support/isolate-external-services.js`.
- A suíte não usa credenciais, dados pessoais, Google Calendar, Firestore ou serviços externos.
- A página `homologacao.html` é aberta sem parâmetros de configuração, validando o estado fail-closed e o aviso de homologação.

Os testes unitários existentes continuam independentes e são executados por
`npm test`. No GitHub Actions, o job **E2E — navegador real** instala o
Chromium e executa `npm run test:e2e` separadamente.
