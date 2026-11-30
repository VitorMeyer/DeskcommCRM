# Fixtures uazapi

Fixtures sanitizadas de contratos documentados e capturas parciais. Não substituem
validação live dos eventos ainda ausentes no spike.

- Nunca inclua token de instância, URL de webhook, número de telefone ou nome real.
- Nunca inclua URL assinada, `mediaKey`, hash de mídia, `directPath` ou `streamingSidecar`.
- Identificadores usam valores de teste e o token é um marcador sem validade.
- A forma do payload é preservada para testar parser, classificação e remoção de segredo.

## Capturas reais de mensagem pelo celular, edição, reação e grupo

`messages-outbound-*`, `messages-*-editada*`, `messages-*-reacao`, `messages-grupo-*`
e `groups-*` vêm do repositório público de exemplos de webhook citado no PRD 07
(github.com/TitoBahe/uazapi-webhook-events-examples), lidos em 2026-11-17. Telefones,
identificadores opacos (`@lid`), nomes, ids de grupo, token, `BaseUrl`, URLs de mídia,
miniaturas e hashes de mídia foram trocados por valores de teste antes de entrar aqui.
Os ids de mensagem (`AC…`) foram mantidos: são o que liga a edição e a reação à original.

`instance-status-connected.json` e `connection-connected.json` têm a FORMA lida da
instância de teste do dono (2026-11-17), com número, nome, ids e URLs trocados.
A resposta real de `GET /instance/status` traz `status.jid` como texto
(`"<número>:<aparelho>@s.whatsapp.net"`), não o objeto `{ user }` da especificação v2.6.9.

`messages-update-grupo-delivered.json` e `messages-update-grupo-read.json` têm a FORMA
dos recibos de grupo lidos na instância de teste do dono (2026-11-19): em grupo, o
`messages_update` vem com `Type: "GroupReceipts"` e o estado POR PARTICIPANTE em
`Receipts[].state`, sem `state` no evento. Números, ids e o id da mensagem foram trocados.

## Lotes reais do histórico do pareamento (`history-*.json`)

Capturados na instalação de teste em 2026-11-30, num pareamento novo por QR (histórico
normal, ~90 dias), pelos 83 lotes que o arquivo de webhooks guardou (números no PRD 07).
A amostra foi escolhida e sanitizada **no servidor**, e só o resultado saiu de lá:

- `history-messages-lote-a.json`: um lote `event: "messages"` com 36 mensagens que cobrem
  os 22 `messageType` vistos (individual e grupo de cada um, quando havia), enviada pelo
  número, com `quoted`, com `edited`, com `sender_lid`/`chatlid` e uma anterior a 2026-09.
- `history-messages-lote-b.json`: um lote seguinte que REPETE uma mensagem do lote A — a
  repetição entre lotes existe (42 em 22.012) e o upsert por `messageid` é obrigatório.
- `history-chats.json` (5 conversas: individual com e sem mensagem no histórico, grupo com
  e sem mensagem, uma com não lida; nenhuma arquivada ou fixada veio na amostra), `history-calls.json` (2 ligações), `history-labels.json` (as
  etiquetas) e `history-status.json` (o lote vazio de conclusão, `batchHistoryStatus: complete`).

Sanitização por lista do que pode ficar: só valores de enumeração (`EventType`, `event`,
`messageType`, `mimetype`, `source`, `status`…) passam; todo outro texto vira valor de teste.
Telefones (`1555555NNNN`), LIDs (`90000000NNNNN@lid`), grupos (`120363000000NNNNNN@g.us`) e
ids de mensagem (`TEST_HIST_NNNN`) são trocados de forma CONSISTENTE, então `quoted`,
`edited`, `chatid` e `sender_pn` continuam apontando uns para os outros. `URL`, `directPath`,
`mediaKey`, hashes e miniaturas EXISTEM no `content` com valores falsos
(`https://example.invalid/…`, `SEGREDO_DE_TESTE_N`); coordenadas viram um ponto fixo de teste.
A conferência final reprovaria se qualquer texto original de 4+ caracteres ou número de 8+
dígitos que não seja relógio aparecesse num valor trocado (sobraram dois, conferidos à mão:
o `content` de um álbum, que só tem contadores, e o `fileLength` de um vídeo).

**Forma que a importação precisa respeitar** (difere do evento ao vivo):

- `content` vem como JSON **guardado em texto** em todo tipo menos `Conversation` (onde é o
  próprio texto). A mídia traz a referência do WhatsApp dentro dele (`URL`, `directPath`,
  `mediaKey`, `mimetype`, `fileLength`, `caption`, `seconds`, `fileName`), mas `fileURL`
  (o link da própria uazapi) vem VAZIO em todas.
- Grupo vem junto (`isGroup`, `groupName`), mesmo com `excludeMessages: ["isGroupYes"]`.
- `quoted` e `edited` são ids de mensagem, que podem não estar no histórico.
