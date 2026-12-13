# Guia de comandos do WhatsApp para a Amanda (issue #75)

Texto pronto para o Rafael enviar à Amanda pelo WhatsApp, para ela
salvar/favoritar na conversa com o número da Meta. Todos os exemplos
abaixo foram conferidos contra o parser real
(`backend/whatsapp-commands.js`) e estão cobertos por teste em
`backend/test.js` ("guia da Amanda: todos os exemplos do texto
pronto são entendidos pelo parser").

## Texto pronto para enviar

```text
Oi, Amanda! 💅 Aqui vão os comandos que você pode mandar para o número do Atelier para mexer nos preços do site, sem precisar de ninguém:

👀 VER PREÇOS
• quais são os preços?
• o que está disponível?

💰 MUDAR PREÇO
• volume brasileiro agora é 120
• manutenção do brasileiro 90

🎉 PROMOÇÃO
• promoção: russo 150 até domingo
• 20% de desconto no brasileiro até dia 30/12
• encerra a promoção do brasileiro

🚫 ACABOU O MATERIAL
• acabou o material, bloqueia o brasileiro por 3 dias
• chegou material, desbloqueia o fio a fio

📅 DIA QUE NÃO VAI TRABALHAR
• amanhã não trabalho
• bloqueia dia 25/12
• sexta trabalho até as 15h
• sexta só a partir das 11h
• bloqueia sexta das 14h às 16h
• sexta não trabalho à tarde
• próxima sexta não trabalho
• tira o bloqueio de sexta
• desbloqueia dia 25/12
• quais dias estão bloqueados?

↩️ ERROU?
• desfaz (volta a última alteração)

❓ ESQUECEU OS COMANDOS?
• o que eu posso fazer? (mostra os exemplos de novo)
• ajuda (também funciona)

⚠️ O MAIS IMPORTANTE
Nada muda sem você responder SIM. Ele sempre pergunta antes, tipo: "Entendi: Volume Brasileiro de R$ 130 para R$ 120. Confirma?"
• Respondeu sim = muda no site (atualiza em até 1 minuto)
• Respondeu não = cancela, não muda nada
• Demorou mais de 10 minutos para responder = ele esquece o pedido, é só mandar de novo

Se ele não entender, ele pergunta de novo em vez de chutar. É só escrever de outro jeito, um pedido de cada vez. 😊
```

## Notas para o Rafael (não enviar)

- A promoção e o bloqueio com prazo vencem sozinhos: o preço cheio
  e a disponibilidade voltam sem ninguém mexer.
- O `desfaz` também pede confirmação com `sim` antes de voltar.
- Bloqueio de horário/dia (#77) já está no texto pronto; o bloqueio
  vira evento no Google Calendar e o site para de oferecer o horário.
  Agendamento já existente no período é avisado na confirmação e
  nunca é cancelado sozinho. Um dia por comando; "próxima sexta" é a
  sexta da semana seguinte; turno da manhã é 9h–12h e da tarde
  12h–19h, sempre por extenso na confirmação.
