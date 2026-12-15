# PRD 07 — Canal uazapi (WhatsApp não-oficial)

**Status:** Em implementação — roteiro J79 completo pela tela; aceite pendente do critério de LGPD | **Versão:** 1.3 | **Data:** 2026-11-26

> **Estado de execução em 2026-11-26.** Legenda: ✅ provado por teste automatizado (unitário ou de banco); 🟡 implementado, **sem** prova contra a API viva nem pela tela; `[ ]` não feito. "Pela tela: J79.x" diz que o caso também passou na instalação de teste, com instância paga.
>
> - **Onde está o código.** Branch `feat/canal-uazapi` do fork (`origin`). Última sincronização com o canônico em 2026-12-15 (`upstream/main` 212e6875b, 4 conflitos; merge `de9d44fbd`). As anteriores: 2026-12-12 (f84f56077, merge `b7c2a24da`), 2026-12-01 (`6ba281e63`), 2026-11-26 (c45028c9c, 2.011 commits, 22 conflitos) e 2026-11-17 (4cf6fd0ce); o atraso de hoje se mede, não se anota: `git fetch upstream && git rev-list --count HEAD..upstream/main`. **Decisão do dono (2026-11-17): o trabalho fica no fork**, sempre atualizado com o canônico; sem issue nem PR por ora. O molde de provider novo no canônico é o commit do robô do Telegram (`3f5699b7d`, #3440).
> - **Migrations:** `20261215210545_9729_canal_uazapi.sql` e `20261215210546_9730_historico_do_pareamento.sql` (foram `9613`/`9614` até 2026-12-12 e `9699`/`9700` até 2026-12-15: o canônico usou os números). A do canal foi `9500` entre as sincronizações de 2026-11-26 e 2026-12-01 (o canônico usou o 9500 para a agenda) e `9412` antes disso: a `9418` (Efí Bank) e a `9471` (chat no site) do canônico redefinem as mesmas listas e, rodando depois, apagariam o `'uazapi'`; antes ainda, a `0659` colidiu com o canônico. Número medido por `pnpm checar:colisao-de-migration upstream/main` contra 135 PRs abertos. Ela reescreve três CHECKs com a lista **inteira** — sem isso, rodando depois da `9342`, apagaria `'telegram'` do vocabulário, e o git não acusa. Descreve-se só no cabeçalho `-- manifest:` (o `MANIFEST.md` não recebe linha nova; `manifest-x-migrations.test.ts`).
> - **Liga pela tela.** `UAZAPI_ENABLED` saiu: o canal é o módulo da instalação `canal_uazapi` (Administração › Sistema), no molde do `canal_bot`. O módulo decide a OFERTA (aba e rota de conectar respondem 404 desligado); conexão já feita segue atendendo.
> - **Payloads reais.** Mensagem pelo celular, edição, reação e grupo vieram de capturas públicas (github.com/TitoBahe/uazapi-webhook-events-examples), sanitizadas em `tests/fixtures/uazapi/`. A especificação conferida agora é a **v2.6.9** do OpenAPI.
> - **O que tem prova.** `pnpm test:db`: install e update do baseline com `ON_ERROR_STOP=1`; em 2026-12-15, as 359 regras de isolamento declaradas estavam todas no banco, pelo `update.sh` deste checkout e pelo da v1.151.0, e os 817 arquivos de invariantes passaram. Typecheck e lint verdes. Testes do canal contra fixtures reais; sabotagem medida: desfazer o conserto da mensagem pelo celular derruba 1 caso de 55, desfazer o desvio de grupo derruba 4 de 55.
> - **O que tem prova pela tela.** Os 25 casos do roteiro **J79** (`docs/testing/user-journey-map.md`) rodaram na instalação de teste com uma instância paga, de 2026-11-17 a 2026-11-26: 24 passaram e o J79.11 passou em parte (sem localização). Três só passaram depois de consertos (J79.4, J79.10 e J79.18), descritos na própria linha.
> - **O que NÃO tem prova.** Envio de localização pela tela (o Inbox não o oferece em nenhum canal; existe pela API e pelo MCP); descrição e transcrição de mídia por IA neste canal; o erro 463, que não é provocável sob comando; o IP de saída da região do número; e o critério de LGPD (retenção da uazapi documentada), que não tem documento.
> - **Instalação de teste:** em `1.126.0+uazapi.4810319` desde 2026-11-27 (baseline desta branch aplicado na 1ª passada, sem erro inesperado; as três listas de provider conferidas no banco); o roteiro terminou com a conexão removida (J79.23), então ela está sem conexão uazapi ativa.
> - **Histórico:** as rodadas de 2026-09-28 a 2026-10-14 (renumerações, sincronizações por stash, primeiro teste vivo com instância gratuita) estão no `git log` da branch e na versão 1.1 deste PRD.

---

## Visão geral (1 parágrafo)

Integrar a **uazapi** como sexto transporte de WhatsApp do DeskcommCRM, ao lado do WAHA. A uazapi é um serviço SaaS que pareia por QR ou código, detecta ban por número novo e hospeda a sessão deles — não é imagem Docker. Entra **opcional e desligada por padrão**, com credencial por conexão (URL + token da instância, cifrados), e herda o anti-ban e os horários que o seam de canais já cobre. O trabalho de verdade está em normalizar a entrada (ingest), o ciclo de sessão (QR/código/reconectar/excluir) e o vigia do worker.

---

## Por que agora

1. **Demanda de alternativa ao WAHA.** O WAHA é instável em escala (medido em produção: desconexões frequentes). A uazapi oferece estabilidade comparável à Cloud API, com motor bem mais barato (whatsmeow em Go, não Node).
2. **Modelo de distribuição.** DeskcommCRM é self-host, e o cliente é quem paga a infra. Pedir que instale mais um contêiner (WAHA) é um ônus. A uazapi tira isso: é SaaS, o cliente já contrata um servidor com eles.
3. **Tempo de implementação curto.** O seam de canais já existe. Faltam peças de sessão e entrada que são genéricas — fiz o mapa de acoplamento. Duas sessões paralelas conseguem fechar em 3–4 sprints.
4. **Sem nova dependência crítica.** O WAHA continua como default e padrão. Quem não contratar uazapi não muda nada no `.env` nem no compose.

---

## Escopo

### Entra (MVP)

- ✅ Registro do provider em `lib/channels/` (tipo, matriz de capabilities, ADAPTERS, session-ref, apresentação). Provider sem linha na matriz não compila (`Record<ProviderDeMensagem, …>`).
- ✅ Schema: colunas aditivas, CHECKs do provider, índices únicos parciais (instância entre ativas; uma por organização) e dedup que preserva a linha mais antiga. Tripla migration + apêndice + MANIFEST; `pnpm test:db` verde em install e update.
- ✅ Credencial por conexão: URL do servidor + token da instância, cifrados em `channel_sessions`. Testada com `fetch` simulado (token nunca em claro, webhook registrado antes de salvar, troca de instância). Pela tela: J79.2, J79.3 e J79.22 (troca para instância de outro servidor e volta).
- ✅ **Trocar o token e remover não dependem do token antigo** (achado do primeiro teste vivo, 2026-10-14: a instância gratuita expirou ~1 h depois de criada, o servidor passou a recusar o token, e a conexão não saía mais da tela — remover pedia ao servidor, com o token morto, que apagasse a instância; o token de outra instância era recusado com "desconecte antes", e Desconectar só aparecia com o número conectado). Agora:
  - credencial recusada (401/403) nas operações de sessão é desfecho com nome (`CredencialRecusadaError`): a tela diz "o servidor recusou o token salvo — troque ou remova", para de consultar e esconde QR/código;
  - **trocar o token** grava na MESMA linha (mesmo canal, mesmo acesso da IA e histórico): mesma instância com token novo, ou OUTRA instância quando o número atual não está conectado. Com o número conectado, a troca de instância é recusada — desconectar primeiro, e desconectar não depende do token estar vivo;
  - **remover** é a exclusão comum da Central (`DELETE /api/v1/channel-sessions/[id]`, com o diálogo que mostra o que fica guardado): desconecta o número na instância em best-effort, rotaciona a URL do webhook e arquiva ou apaga a linha. **A instância não é apagada no serviço**: quem a criou foi o cliente, no painel deles. O webhook do CRM fica nela, apontando para um caminho morto, e a próxima conexão à mesma instância o reaproveita. **Trocar de instância é diferente** (decisão do dono, 2026-11-19): depois de salvar a nova, o CRM apaga o PRÓPRIO webhook da anterior, em best-effort (a anterior costuma estar expirada), e a auditoria `channel.connected` diz se conseguiu (`webhook_da_instancia_anterior`);
  - a conexão removida sai da aba (a tela mostrava a linha arquivada, com botões que respondiam "Este canal foi excluído"). Reconectar depois é linha nova, também para a mesma instância — como no canal por QR; a removida fica arquivada com o histórico dela.
- ✅ Tela "Conectar uazapi": colar URL e token de uma instância já criada no painel deles, validar na hora, guardar cifrado. Pela tela: J79.2 e J79.3; não há E2E automatizado (ver o item dos testes).
- ✅ Métodos de sessão no `ChannelAdapter` (novo grupo opcional `sessao?`). Pela tela: J79.4, J79.5, J79.21 e J79.23:
  - `connect(QR|code)`: abre o fluxo de pareamento.
  - `getStatus`: consulta estado (`disconnected`, `connecting`, `connected`, etc.), traduz para o vocabulário do banco (`SCAN_QR_CODE`, `WORKING`, `STOPPED`, `FAILED`).
  - `disconnect`: encerra a sessão, exige novo QR.
  - Sem `delete`: apagar a instância no serviço não é papel do CRM (ver o item acima). Excluir o canal é a rota comum, que desconecta pelo `disconnect`.
- ✅ Rotas de QR e pareamento que testam se o método existe, reutilizando o `PairingOptions` para WAHA e uazapi. Pela tela: J79.4 (QR) e J79.5 (código).
- ✅ Webhook: registrado pelo modo AVANÇADO (`action: add|update|delete`) em `lib/channels/uazapi/webhook-remoto.ts` — o modo simples sobrescrevia o webhook que o cliente já tinha na instância. O do CRM é achado pela rota de entrada; o de outra origem nunca é tocado; sobras desta instalação são reaproveitadas. Filtros: `wasSentByApi` sempre, `isGroupYes` enquanto nenhum grupo está ligado. Pela tela: J79.6 e J79.22 (o webhook de outra origem ficou com o mesmo id e a mesma configuração).
- ✅ Parser + processador normalizado de eventos em `lib/channels/uazapi/`. Pela tela: J79.7 a J79.19:
  - Dedup por `(organization_id, messageid)` (não é `id`).
  - Echo (`wasSentByApi:false` + filtro).
  - Grupos (`isGroup:true` → `@g.us`).
  - LID (resolve do `sender_lid` quando houver).
  - ACK: `messages_update` → `status_message_sent/read`, relógio em segundos.
  - Edição e apagamento.
  - Presença (digitando/gravando).
  - Eventos de conexão → sincroniza saúde e warm-up.
- Estado observado: mensagens, dedup compartilhada, identidade PN/LID, localização recebida, ACKs (pelo passo de desfecho comum), apagar-para-todos (`revoked_at`, a linha permanece) e transições de conexão (com `last_status_change_at` só quando o status muda).
  - ✅ **Mensagem pelo celular do dono** (`fromMe`): o cliente é o `chatid` (+ `chat.wa_chatlid`); `sender_pn`/`sender_lid` são do PRÓPRIO número da empresa (payload real) e não entram na identidade. Pausa a IA pelo passo comum.
  - ✅ **Edição** (payload real): chega como mensagem nova com `edited` = id da original; altera a original (`aplicarEdicaoZernio`), sem duplicar a fala.
  - ✅ **Reação**: recebida pelo módulo único `gravarReacaoDeMensagem` (#2797), enviada por `sendReaction` (`POST /message/react`, só `id` e `text`), `podeReagir: true`.
  - ✅ **Grupo**: vai para `gravarMensagemDeGrupo` (`lib/grupos/`), o mesmo caminho do canal por QR — só grava grupo ligado em Conexões › Grupos, o banco emite `message.group_received` (IA, follow-up e automação não enxergam grupo, salvo `ia_responde`). O adapter tem `listGroups` (paginado, sem participantes) e `setGroupIntake` (filtro `isGroupYes` no webhook desta conexão, com troca confirmada por releitura). Antes, a mensagem de grupo entrava como conversa individual com quem escreveu.
  - **Ignorados de propósito:** presença (o webhook nem a assina), recibo que partiu do próprio número (`IsFromMe`), eventos `groups` (entrar/sair) e tipo sem texto nem mídia (o corpo fica em `webhook_events_log`; o reprocessador automático hoje só atende o WAHA).
- 🟡 Adapter de envio (`send`, `resolveRecipient`): texto, mídia, contato, localização e reação estão implementados. 463 fica `queued`, abre aviso deduplicado na Central e encerra o job sem reenvio automático; 429 persiste `Retry-After` e agenda o reenvio durável no caminho de agente/automação. Os dois caminhos têm testes unitários. Pela tela: texto, mídia, contato e reação (J79.8, J79.11, J79.14, J79.20); localização e os erros 463 e 429 não.
- 🟡 Métodos opcionais do adapter:
  - `fetchInboundMedia`: chama `POST /message/download`, retorna URL pública por 2 dias.
  - `checkHealth`: `GET /instance/status`.
  - `signalTyping`: `POST /message/presence`.
  - `editMessage` / `revokeMessage`: `POST /message/edit` e `POST /message/delete`.
- 🟡 Vigia: o `channel-health` (genérico, via `checkHealth` do adapter) **já cobre** o uazapi — corrige o espelho e abre o aviso. O `session-reconciler` (worker) segue só WAHA e **não** religa sessão uazapi; o redrive dele já exclui sessões sem `waha_session_name`. Religar `STOPPED` é decisão em aberto (seção abaixo).
- ✅ Testes de matriz, vocabulário, isolamento RLS (invariante de banco) e `lint:channels`. `[ ]` E2E: um dublê HTTP local **não serve** aqui — a URL do servidor é entrada do tenant e o app recusa `http:` e IP privado em produção (guarda anti-SSRF); enfraquecê-la só para teste seria pior que não ter o E2E. Ver "Próximos passos".
- ✅ Módulo da instalação `canal_uazapi` (Administração › Sistema, desligado de fábrica, molde do `canal_bot`): desligado, a aba some e a rota de conectar responde 404 (`app/api/v1/channels/hosted-session/route.test.ts`); conexão já feita segue atendendo. Substitui o antigo `UAZAPI_ENABLED`, que saiu do `.env` — o canônico decidiu que liga/desliga mora na tela. Prova pela tela: J79.1.
- ✅ Changelog com fragmento `.changes/` (`pnpm release:conferir` valida a forma). O texto vira nota pública: revisão humana antes do corte.

### Não entra (V2 ou nunca)

- ❌ Criar instância automaticamente com `admintoken`. (Requer decisão sobre privilégio mínimo e armazenamento de token do servidor.)
- ❌ Usar filas, campanhas ou `delay` da uazapi direto. (Pularia `before_send` e o anti-ban.)
- ❌ Chatbot ou agente embutido da uazapi. (Ambição fora do escopo do MVP.)
- ❌ Exportar para o CRM deles (kanban, leads de tag). (Integração bidirecional, complexa.)
- ❌ Retirar o WAHA de `required()` ou do compose. (Risco de quebra retroativa.)

---

## Contrato conferido contra a especificação (OpenAPI v2.4.2, 2026-09-28)

Conferido campo a campo contra `https://docs.uazapi.com/openapi-bundled.json` (v2.4.2), não contra memória:

| O que o código faz | O que a especificação diz |
|---|---|
| `POST /send/{text,media,contact,location}`, `/message/{presence,edit,delete,download}`, `/instance/{connect,disconnect}`, `DELETE /instance`, `GET /instance/status`, `POST /webhook` | Todos existem, no método usado, com os corpos que o adapter monta (`number`, `text`, `replyid`, `type`/`file`/`mimetype`/`docName`, `fullName`/`phoneNumber`, `latitude`/`longitude`/`name`/`address`, `presence`, `id`, `phone`). |
| Estados `disconnected`/`connecting`/`connected`/`hibernated` → vocabulário do banco | É exatamente o enum documentado de `instance.status`. `registering`/`registration_conflict` (que o mapa também trata) **não** estão no enum. |
| `excludeMessages: ["wasSentByApi"]`; eventos `messages`, `messages_update`, `connection`, `history` | Todos válidos; a própria documentação manda usar o filtro para evitar laço. `presence` existe como evento, mas **não** é assinado. `history` (desde 2026-11-30) traz os lotes do pareamento com `EventType: "history"` — inclusive `event: "messages"` — e o leitor os devolve como `historico_so_arquivado` antes de qualquer outra leitura: nenhum lote vira mensagem nova. |
| `external_id = messageid` (curto) | Edit, delete e download aceitam o `messageid` curto **ou** o id completo (`owner:messageid`). |
| Apagar para todos | Gera `messages_update` com o estado `"Deleted"` — é o que vira `revoked_at`. |
| Reação | `POST /message/react` só precisa de `id` e `text`. Não integrada: o CRM não tem envio de reação em **nenhum** canal (decisão de produto). |
| Erro 463 | `provider_code: 463` no corpo; existe `GET /instance/wa_messages_limits` (restrição temporária/limite de novas conversas) — oportunidade futura de detalhar o aviso. |
| Relógios | Mensagem em **milissegundos**, recibo (`messages_update`) em **segundos** (visto nas fixtures reais); o parser aceita os dois. |

---

## Decisões do dono do produto

Tomadas em 2026-11-17: (a) o trabalho fica no **fork**, atualizado com o canônico; (b) **grupos são modelados** (feito, ver Escopo); (c) **reação entra** — o canônico já tem reação como recurso do produto (feito); (d) a edição foi resolvida pelo payload real (feito).

Em aberto:

1. **Religar sessão `STOPPED` sozinho?** `STOPPED` mistura `disconnected` (quase sempre deslogado — `connect` só gera um QR novo, que expira e volta a `STOPPED`, alternando estados e gerando aviso à toa) e `hibernated` (sem endpoint de reativação). **Recomendação:** não religar automaticamente; o `channel-health` já avisa e a pessoa clica em "Gerar QR Code". Implementado assim.
2. **Criar a instância pela tela com o `admintoken`.** Tira o passo "vá ao painel da uazapi", mas o `admintoken` abre o SERVIDOR inteiro (todas as instâncias, inclusive as que não são do CRM). **Recomendação:** depois do roteiro J79; se entrar, guardado só no nível da instalação (/admin/sistema), nunca por empresa.

---

## Critérios de aceite

### Decidido (conforme a pesquisa da API)

| Critério | Prova |
|---|---|
| Webhook sem HMAC → autenticação por token opaco no path + comparação em memória | Teste de isolamento RLS: token de org A não pode escrever em B |
| Mídia recebida chega criptografada → chamar `POST /message/download` | Teste e2e: imagem/áudio/documento recebidos aparecem na conversa |
| `messageid` curto em acks, `id` longo em respostas de envio → guardar `external_id = messageid` | Ack correlaciona com `messages.external_id`, edição e apagar funcionam |
| Echo filtrado por `excludeMessages: ["wasSentByApi"]` | Mensagem do atendente pelo telefone não duplica |
| Erro 463 (TIMELOCK) → `queued` com flag, sem retry automático | Aviso na Central, mensagem entra em retardo visível |
| Estados: `disconnected`, `connecting`, `connected`, `hibernated`, `registering` → traduzem para CHECK do banco | Status ao vivo reflete no banco |
| Token em claro no payload → removido antes de gravar em `webhook_events_log` | Audit log não expõe credencial |
| LGPD: mídia fica 2 dias no CDN, histórico 7 dias no banco deles | Termos de processamento atualizados, política de retenção documentada |

### Incerto (decidir no spike)

| Questão | Opções | Bloqueador? |
|---|---|---|
| Suportar múltiplas instâncias por servidor (e.g., `org_a` e `org_b` ligadas a servidores uazapi diferentes)? | (A) Uma instância por servidor, guardar URL+token em `env` como WAHA. (B) Uma instância por organização, guardar em `channel_sessions`. | Não (v1 é B, v2 é A) |
| Transcodificar PTT para opus-only ou deixar vir como ogg? | (A) Deixar como está (já é ogg/opus no upload). (B) Confirmar com spike e colocar capabilities `voiceNote:"opus-only"`. | Não (estético) |
| Limpar sessões hibernadas? | (A) Congelar em estado `hibernated`, não tentar reativar. (B) Deletar após N dias. | Não (v1 é A) |
| Entrega de templates (fora da janela de 24h)? | A uazapi não tem templates. Resposta: templates é só Meta/Datafy. Uazapi sempre freeform. | Não (resolvido) |

---

## Decisões arquiteturais

### D1: Credencial por conexão (não por servidor)

**Decisão:** Guardar URL + token cifrados em `channel_sessions`, não em `.env`.

**Por quê:**
- Cada organização traz sua própria instância uazapi → isolamento por construção.
- Nenhuma mudança em packaging: `lib/env.ts`, `install.sh`, compose ficam iguais.
- Menor privilégio: um token comprometido afeta uma organização, não todas.

**Custo:** Operador cria a instância no painel da uazapi antes de conectar no CRM. (V2 pode automatizar com `admintoken` se houver demanda.)

### D2: Ao lado do WAHA, não no lugar

**Decisão:** O WAHA continua default e instalação padrão.

**Por quê:**
- Retrocompatibilidade: clones existentes não se quebram.
- WAHA é a opção saudável quando o cliente roda Docker. Uazapi é a alternativa quando não quer contêiner.
- Permite o cliente escolher na tela.

### D3: Processador normalizado (não cópia de ingest)

**Decisão:** Criar `lib/channels/uazapi/ingest.ts` com eventos traduzidos para um formato intermediário, reutilizando `pos-entrada` e workers genéricos.

**Por quê:**
- Elimina duplicação de dedup, eco, comandos, acks, edição, apagamento.
- O WAHA segue como está; migração dele vira PR separado (Fase 3b do seam).
- Menos oportunidade de divergência entre implementações.

### D4: Sessão no adapter (método opcional)

**Decisão:** `ChannelAdapter` ganha um grupo opcional `sessao?: { connect, getStatus, disconnect }`. (Tinha `delete`, que apagava a instância remota; saiu em 2026-10-14 — a instância é do cliente, e a exclusão do canal é da rota comum da Central.)

**Por quê:**
- WAHA continua com as rotas atuais, não é tocado.
- Rotas de QR e pareamento testam presença do método.
- O compilador garante que provider novo declara ou não tem sessão.
- Abre porta para `wacalls` (voz, também tem QR).

---

## Fases

### Fase 0: Spike (1 sprint)

**Entrega:** Validação de incertezas, fixtures de payloads, decisão final sobre questões do D3.

**Atividades:**
1. Criar servidor de teste na uazapi (instância grátis expira em 1h — só para capturar exemplos).
2. Capturar payloads reais: mensagem de texto, imagem, áudio/PTT, vídeo, contato, reação, edição, apagamento, ack, presença.
3. Testar cada erro: 463 (TIMELOCK), 429 (rate limit), timeout de QR/code.
4. Confirmar: conversão de áudio (fica ogg ou precisa transcodificar?), retenção de história (7 dias mesmo?), validade de URL de mídia (2 dias?).
5. Documentar incertezas resolvidas, criar issue com proposta final.

**Prova:** Fixtures versionadas em `tests/fixtures/uazapi/`, issue aberta e referenciada nos PEGs.

---

### Fase 1: Conexão (1 sprint)

**Entrega:** Instância uazapi pode ser conectada na tela, número aparece `WORKING`.

**Atividades:**
1. Registrar provider: `ChannelProvider`, matriz (banRisk:true, groups:full, …), ADAPTERS, session-ref, `channelBrand`.
2. Schema: migrations 0XXX com colunas aditivas, CHECKs de `provider` / `provider_ref`, índice único parcial, apêndice no baseline.
3. Tela: "Colar URL e token" com validação `GET /instance/status` na hora.
4. Adapters: stub do `send`, `resolveRecipient`, métodos de sessão (`connect`, `getStatus`, `disconnect`, `delete`).
5. Registro de webhook: `POST /webhook` com filtro `excludeMessages: ["wasSentByApi"]`.

**Prova:** 
- Número conectado aparece em "Conexões" → "Números ativos" (UI).
- Tela de QR e pareamento funcionam.
- Status `WORKING` gravado no banco, refletido no retrato (`lib/instalacao/retrato.ts`).
- Teste de integração: criar sessão, QR aparece, desconectar.

---

### Fase 2: Saída (1 sprint)

**Entrega:** Agente e automação conseguem enviar por uazapi.

**Atividades:**
1. Implementar `send()` completo: texto, mídia (imagem, áudio/PTT, vídeo, documento), contato, localização, reação, edição, apagamento.
2. Mapear erros: 463 (TIMELOCK) → `queued`, 429 (rate limit) → retry com backoff.
3. Mapear JID: número puro → `...@s.whatsapp.net`, `@lid`, `@g.us`, preservar opaco.
4. `echoExternalIds`: comparar `messageid` nos dois sentidos (enviado vs. webhook).
5. Vigia do worker: testa presença de `connect()`, reconecta sessões `STOPPED`.

**Prova:**
- Mensagem de agente e automação saem pela UI, e2e.
- Erro 463 gera aviso na Central e entra em fila (não dispara retry).
- 429 rerespetta `Retry-After` e reinsere em fila.

---

### Fase 3: Entrada (2 sprints)

**Entrega:** Conversa bidirecional com cliente, acks, edição, apagamento, eventos de saúde.

**Atividades:**
1. Parser: `lib/channels/uazapi/envelope.ts` (Zod do contrato).
2. Ingest: `lib/channels/uazapi/ingest.ts` com dedup, echo, LID, grupos, acks, edição, apagamento, presença, eventos de conexão.
3. Reuso: `pos-entrada`, `comando-de-canal`, `sincronizarSaudeDaConexao`, worker de mídia (`fetchInboundMedia` retorna URL pública de 2 dias).
4. Testes: spike de 42 cenários (texto, mídia, LID, grupos, acks, edição, apagamento, presença, conexão).

**Prova:**
- Conversa completa com agente e atendente.
- Imagem/áudio/documento recebidos são persistidos e aparecem na UI.
- Ack (entregue/lido) reflete status.
- Edição e apagamento funcionam.
- Presença "digitando…" aparece no cliente.
- Status `DISCONNECTED` / `FAILED` alimenta o warm-up e desativa o envio.

---

### Fase 4: Opcional (V2)

**Entrega:** Automatizar criação de instância; retirar WAHA de obrigatório; migrar WAHA para ingest normalizado.

**Atividades:**
1. Guardar `admintoken` do servidor em `environment` ou `organizations.settings`, validar privilégio.
2. Rota `POST /instance/create` com `admintoken`.
3. Remover `required()` de `WAHA_*` em `lib/env.ts`, substituir com guarda de "nenhum transporte configurado".
4. Migrar `lib/waha/ingest.ts` para o processador normalizado.

---

## Restrições (Não-negociáveis)

| Restrição | Razão |
|---|---|
| SaaS hospedado por eles; cliente não instala | Modelo de receita deles, fora do controle nosso. Temos que aceitar ou não trabalhar com eles. |
| Webhook sem HMAC; token em claro no payload | Arquitetura deles. Compensamos com token opaco no path e leitura de memória. |
| Mídia fica 2 dias no CDN, história 7 dias no banco deles | LGPD: eles são suboperadores, cliente é o controlador. Documentar e avisar. |
| Erro 463 é bloqueio do WhatsApp, não nosso | Sem controle nosso. Resposta: aviso e fila visível. |
| Termos de uso inacessíveis (URL offline) | Risco: não confirmamos revenda/white-label. Mitigation: abrir issue com mantenedor antes de publicar. |

---

## Métricas de sucesso

| Métrica | Target | Medida |
|---|---|---|
| Instâncias criadas / mês (instalação com uazapi ativa) | ≥ 5 | Dashboard interno |
| Mensagens por uazapi / mês (clientes pagando) | ≥ 10k | `messages.provider = 'uazapi'` |
| Taxa de sucesso de envio | ≥ 98% | `messages.status = 'delivered'` / total |
| Tempo médio de ack | ≤ 30s | `messages_update.Timestamp - messages.messageTimestamp` |
| Uptime percebido (sem desconexão > 5min) | ≥ 99.5% | Monitoramento de health check |
| Taxa de defeito crítico por mês | ≤ 1 | Issues de produção ligadas a uazapi |

---

## Riscos

| Risco | Probabilidade | Impacto | Mitigação |
|---|---|---|---|
| Política de assinatura muda, ficamos fora do SaaS deles | Média | Alto | Acompanhar releases, manter contato com time deles. |
| Webhook fica indisponível, eventos não chegam | Baixa | Alto | Implementar SSE como fallback (já têm suporte). |
| Instância hibernada não volta (não há endpoint) | Média | Médio | Reconectar automaticamente ao notificar saúde = false. |
| Cliente não consegue criar instância (intuitivo?) | Média | Médio | Documentar com print do painel, vídeo. |
| ID vs messageid confundindo em acks | Média | Médio | Testes de spike com payload real capturado. |
| Credencial cifrada em `channel_sessions` vaza | Baixa | Alto | RLS por `organization_id` (invariante `canal-uazapi.test.ts`). O texto cifrado é legível pelos membros da organização pela API REST, **como nos demais canais** (mesma tabela); o que o protege é a chave de cifra, que é do servidor. Coluna separada/`revoke` de coluna seria mudança de postura para todos os canais. |
| Comportamento real difere das fixtures sanitizadas (edição, mídia grande, grupos, LID) | Média | Médio | Validação viva pendente (Próximos passos); tipo desconhecido é ignorado e o corpo fica em `webhook_events_log`. |
| Banco fora por minutos = mensagem recebida perdida | Baixa | Alto | A rota grava o corpo em `webhook_events_log` **antes** de processar e devolve 500; mas o serviço remoto tenta a entrega poucas vezes (a especificação mostra `attempts: 3`, histórico só em memória) e o cron `webhook-replay` só reprocessa `provider = 'waha'`. Comportamento herdado da rota genérica, não introduzido aqui. **Seguimento:** estender o replay ao provider (contrato próprio, marca `transitoria:` no arquivo). |
| SSRF: a URL do servidor é entrada do administrador da organização | Baixa | Médio | Só HTTPS em produção, sem credencial/fragmento, `redirect: "error"`, DNS checado na validação e a cada chamada, URL de mídia checada antes do download. **Janela de DNS rebinding** entre checagem e `fetch` (mesmo padrão do webhook de saída; as extensões amarram o endereço). Registrado em `docs/threat-model.md`; seguimento: primitiva de fetch com endereço amarrado, em PR próprio. |
| Mesmo número ativo em WAHA e neste canal (migração) | Média | Médio | O banco recusa ("um número vive em UM canal ativo"); a tela avisa com `phone_number_conflict`. O número é gravado só em dígitos, como o WAHA, senão a trava não pega. |

---

## Entregáveis

| Artefato | Fase | Responsável |
|---|---|---|
| Spike report + fixtures | 0 | Developer |
| Issue de proposta (decisões D1–D4) | 0 | Developer |
| Migration + baseline + MANIFEST | 1 | Developer |
| Tela de conexão + adapter de stub | 1 | Developer |
| Adapter de envio completo | 2 | Developer |
| Processador de entrada + testes | 3 | Developer |
| Documentação de LGPD + DPO | 3 | Product / Legal |
| Changelog com fragmentos `.changes/` | 3 | Developer |
| Playbook de troubleshooting | 3 | Documentation |
| Vídeo de onboarding (conectar instância) | 3 | Content |

---

## Definição de Pronto (DoD)

1. [ ] `pnpm typecheck`, `pnpm lint`, `pnpm test:unit` passam zerados. Medido em 2026-10-13, depois da sincronização com `0c05ca348`: typecheck 0 erros (precisa de `NODE_OPTIONS=--max-old-space-size=12288` no Node 24), lint 0 erros (537 avisos; os dois em arquivo nosso, `inbound-turn.ts` linhas 7 e 1301, são do upstream), `lint:channels` sem dívida nova (62 conhecidas). `pnpm test:unit`: exit 1, 2209 arquivos (2 vermelhos, 1 pulado) e 23.065 casos (12 vermelhos, sem linha `Errors`; rodapé e `grep FAIL` batem em 12). Os dois vermelhos NÃO são desta branch: `tests/unit/instalador-idioma-da-cli.test.ts` (11 casos, ambiental: o `/bin/bash` do macOS é a 3.2 e o instalador usa arrays associativos; passa no CI Linux) e `tests/unit/conversao-pelo-canal.test.ts` (1 caso, "com a conexão direta ligada, a etapa segue por ela": o teste fixa `2026-10-06T16:32:50Z` e passou a falhar quando a data fez 7 dias — reproduzido igual num worktree de controle em `upstream/main` limpo). `pnpm test:db` verde (install, update e os 441 arquivos de invariantes, 3.445 casos, com `CONFERENCIA_KIT_RELEASE=v1.80.0`).
2. ✅ RLS testada: admin da organização B não vê, não altera e não cria sessão com o `organization_id` da A (`tests/invariants/canal-uazapi.test.ts`). O webhook resolve a organização pelo token do caminho, nunca pelo corpo, e os efeitos filtram por ela (`uazapi-inbound-desfecho.test.ts`).
3. ✅ Token removido de `webhook_events_log` (corpo, JSON quebrado e cabeçalhos: `uazapi-arquivo-sem-token.test.ts`). O audit de envio é o do handler comum, que não mudou; `channel.connected/reconnected/disconnected/archived` auditados nas rotas de sessão.
4. [ ] Teste e2e em ambiente fresco: conexão, envio, recebimento, ack, edição.
5. ✅ Migration versionada + apêndice idempotente no baseline + linha no MANIFEST; `pnpm test:db` verde (install, update e invariantes).
6. [x] Lint (canais) não menciona provider fora de `lib/channels/` (gate executado: `lint-channels: ok`, 62 débitos conhecidos e nenhum novo).
7. ✅ Matriz de capabilities testada; provider novo = erro de compilação se faltar linha.
8. [ ] Entrega comprovada pela tela (UI de conexões, inbox, agente).
9. [x] Fragmento `.changes/` descrevendo o efeito no operador (presente; revisão final ainda pendente).
10. [ ] Artefato versionado na `main` com attribution das sessões (Opus 5.5 e Haiku 4.5).

---

## Evidência pela tela

Capturas versionadas em `evidence/canal-uazapi/`, e o que cada uma prova:

| Captura | Onde e quando | O que mostra |
|---|---|---|
| `evidence/canal-uazapi/sem-flag-01-conexoes.png` | ambiente local, 2026-10-13 | Sem `UAZAPI_ENABLED`, a Central de Conexões não tem a aba do canal hospedado. |
| `evidence/canal-uazapi/validar-01-conexoes.png` | ambiente local, 2026-10-13 | Com a variável ligada, a aba aparece ao lado das outras. |
| `evidence/canal-uazapi/validar-02-aba-uazapi.png` | ambiente local, 2026-10-13 | O formulário da aba antes de conectar: URL do servidor e token. |
| `evidence/canal-uazapi/validar-03-depois-de-validar.png` | ambiente local, 2026-10-13 | Token recusado pela API real vira "Token recusado pelo servidor." e nada é gravado. Na época o erro só aparecia no aviso que some; desde 2026-10-14 ele também fica escrito na aba. |
| `evidence/canal-uazapi/onboarding-passo-whatsapp.png` | ambiente local, 2026-10-13 | Achado em aberto: o passo de WhatsApp do onboarding não oferece o canal hospedado. |
| `evidence/canal-uazapi/trocar-01-token-recusado.png` | instalação de teste (`plataformaanalice`), 2026-10-14, versão `1.80.0+uazapi.0249ebd` | A conexão real cujo token o servidor passou a recusar (instância gratuita expirada): a aba diz "troque ou remova", traz a URL gravada, esconde QR e código, e não consultou o estado nenhuma vez nos 16 s medidos depois do aviso (antes: um 502 a cada 5 s). |
| `evidence/canal-uazapi/trocar-02-dialogo-remover.png` | idem | "Remover conexão" abre o diálogo comum de exclusão da Central, com o preflight do que fica guardado. A prova cancelou: excluir e trocar a conexão real ficaram para o dono. |

## Próximos passos

1. **Importação do histórico das conversas** (pedido do dono em 2026-11-26, depois da sincronização com o canônico). Hoje o canal só registra o que chega depois de conectar. A importação do canal por QR (#999, `lib/channels/historico/`) já tem o que importa — rodadas curtas com cursor que retoma, prévia antes de confirmar, nenhum efeito de mensagem nova (IA, automação, follow-up, não lidas) e dedup com o que chegou ao vivo pela mesma regra de `external_id` —, mas está presa ao WAHA em três pontos: `rodada.ts` e `previa.ts` chamam `getWahaClient()` direto, `mapear.ts` lê o payload do WAHA, e a rota e a tela exigem `waha_session_name` e a opção "guardar o acervo", que no WAHA precisa estar ligada ANTES do pareamento. Plano:
   - **Seam:** um grupo opcional `acervo?` no `ChannelAdapter` (listar conversas por página, listar mensagens de uma conversa por offset, pedir a mídia). O WAHA o cumpre com o cliente de hoje; a uazapi com `POST /chat/find`, `POST /message/find` e `POST /message/download` (especificação v3.0.2). A rodada e a prévia recebem o acervo do adapter em vez de chamar o cliente do WAHA.
   - **Mapeador por provider:** o payload de `/message/find` vira a linha de `messages` pelas mesmas funções do caminho ao vivo (`external_id = messageid` curto), para a unique recusar o que o webhook já gravou.
   - **Medido em 2026-11-27, só lendo, na instância paga** (pareada em 2026-11-17; medidor `chat/find` + `message/find` + `message/download`, 352 chamadas, só agregados): a lista de conversas guarda pelo menos 400 (344 individuais, 56 grupos; o medidor parou no teto), com última mensagem de março a novembro — mas as MENSAGENS guardadas são só 540, em 39 conversas, e a mais antiga é de 2026-11-20 10:32, exatamente 7 dias antes da medição. Nenhuma é anterior à primeira mensagem que o CRM já tinha (2026-11-17 20:23). Os 90 dias que o celular manda no pareamento NÃO ficam: a retenção observada é de ~7 dias, e a especificação não a declara (só diz 2 dias para a mídia no CDN e que mensagem antiga "não salva na instância" pede `/message/history-sync`). A mídia das 4 mensagens mais antigas respondeu 503 no download — com a instância desconectada, não dá para separar "expirou" de "precisa do aparelho"; medir de novo conectado.
   - **O que isso muda:** importar DEPOIS, lendo `/message/find`, só alcança a última semana — que um número já conectado ao CRM já tem. O valor está no MOMENTO DO PAREAMENTO: o histórico chega pelo evento `history` do webhook (lotes de `messages` e `chats` com o `request_id` do `POST /instance/connect`, e um lote `status` no fim) e precisa ser gravado ali, ou em até ~7 dias pelo `/message/find`, antes da limpeza. Desenho revisado: (a) o webhook desta conexão passa a assinar `history`; (b) o lote vai para o caminho de importação da #999 (marca `historico_importado`, nenhum efeito de mensagem nova), nunca para a ingestão ao vivo; (c) a tela de conectar oferece quantos dias pedir (`history_days`: 90 padrão, até 365) e avisa que vale só para pareamento novo; (d) para número JÁ pareado, a única via é `POST /message/history-sync` por conversa (até 100 mensagens por pedido, com o celular ativo), que fica como ação manual "buscar mensagens antigas" numa conversa, não como importação em massa. O acervo `/chat/find` + `/message/find` serve de rede de segurança para a primeira semana (lote perdido do webhook).
   - **Antes de implementar, medir o evento `history` de verdade:** parear de novo um número com `history_days` e capturar os lotes (formato, tamanho, ordem, se trazem mídia com `fileURL`, se grupos vêm junto) — vira fixture sanitizada, como as do webhook ao vivo.
   - **Captura ligada em 2026-11-30:** o webhook da conexão assina `history` (registrado ao salvar a credencial, antes do QR) e o leitor não processa lote nenhum — o corpo cru fica em `webhook_events_log` (`error_message = 'historico_so_arquivado'`, esvaziado em 7 dias). Sem `history_days` no connect, o pedido é o histórico normal de 90 dias. Conferir a entrega comparando as linhas arquivadas com `GET /instance/history-sync/status` (`totalBatches`, `deliveryStatus`): um lote grande que o arquivo não gravar aparece como diferença ali.
   - **Medido em 2026-11-30 (pareamento novo por QR às 22:57 UTC, histórico normal, sem `history_days`):** o celular mandou à instância 6.480 conversas e 39.118 mensagens (`received`), das quais 16.637 a uazapi descartou como `skippedFiltered` (motivo não declarado). Ela emitiu **83 lotes em ~6 minutos** (`deliveryStatus: delivered`, `serializationFailures: 0`) e o arquivo gravou os 83 (46 MB; o maior lote tem 766 kB — cabe na escrita do arquivo). Por conteúdo: 55 lotes `messages` (39 MB), 25 `chats` (4.786 conversas), 1 `calls`, 1 `labels` e 1 `status` com `batchHistoryStatus: complete` no fim; todos com o mesmo `request_id` e `batchChunkOrder` de 1 a 3. **Mensagens:** 22.012 (21.970 `messageid` distintos — 42 repetidas entre lotes, então o upsert por id é obrigatório), em 339 conversas, de 2026-09 em diante (~90 dias) mais ~120 soltas de 2024-04 a 2026-08 (a última fala de conversas antigas). Relógio em milissegundos; `chatid` individual sempre em `@s.whatsapp.net` (0 por LID; o LID vem em `chatlid`). **Grupo vem junto:** 9.480 das 22.012 são de grupo, mesmo com `excludeMessages: ["isGroupYes"]` no webhook — o filtro de grupos NÃO vale para o histórico, a importação filtra sozinha. **Mídia sem link da uazapi, mas com a referência do WhatsApp:** nenhuma das 22.012 mensagens traz `fileURL` preenchido (as de mídia passam de 3.600: imagem 1.822, áudio 874, figurinha 459, vídeo 312, documento 125, álbum 71, vídeo redondo 28), mas o `content` de cada uma traz `URL`, `directPath`, `mediaKey`, `mimetype`, `fileLength`, `caption`, `seconds` e `fileName`. **`content` é JSON guardado em texto** em todo tipo menos `Conversation` — no evento ao vivo ele é objeto. Os demais campos de cada mensagem são os do evento ao vivo (`messageid`, `chatid`, `fromMe`, `messageType`, `text`, `quoted`, `edited`, `sender_pn`/`sender_lid`, `senderName`, `wasSentByApi`, `isGroup`, `groupName`…), e uma conversa de texto do lote, embrulhada como evento ao vivo, passa pelo leitor de hoje (teste em `uazapi-envelope-payload-real.test.ts`); para mídia, o `content` precisa ser aberto antes. `quoted` aponta para mensagem que está no histórico em 2.308 casos e para fora dele em 84; `edited` vem em 136; nenhuma reação veio. **Nenhum efeito:** o CRM ficou com 0 mensagens e 0 conversas na conexão — nenhum lote virou mensagem nova. Fixtures sanitizadas (no servidor, por lista do que pode ficar) em `tests/fixtures/uazapi/history-*.json`, desde 2026-11-30.
   - **Decisões do dono (2026-11-30):** (1) **grupos: importar todos** os que vierem no histórico, não só os ligados em Conexões › Grupos — a importação não liga o grupo (a IA e a entrada ao vivo seguem pela chave do grupo); (2) **contato só para conversa com mensagem** no histórico (339 na medida), nunca para as 4.786 da lista `chats`; (3) **mídia entra como "mídia do histórico (não baixada)"**, com um botão "baixar" que pede o arquivo à uazapi quando alguém quiser. Consequência medida da (3): a uazapi guarda ~7 dias de mensagem (medida de 2026-11-27), e o `POST /message/download` responde 404 para "mensagem fora do histórico da instância" — o botão tende a funcionar só na primeira semana depois do pareamento, e depois disso a mídia só volta pelo celular (`POST /message/history-sync` da conversa). Medir antes de prometer o botão.
   - **Medido em 2026-11-30, ~1 h depois do pareamento (`POST /message/download` sem base64, 28 mídias do histórico, por idade):** até 7 dias (23/11 a 29/11) → 200 com link, e o link abre (GET de 1 byte → 206); 9, 12 e 16 dias → **404** (fora do que a instância guarda); ~3 a 4 semanas → **500**; março/abril → **404**. A janela é a mesma retenção de ~7 dias das mensagens, contada da data da MÍDIA, não do pareamento. No histórico medido: **275 mídias (308 MB, 212 de grupo) dentro da janela e 3.341 (3,1 GB) fora dela**. Ou seja, o botão "baixar" da decisão (3) só funcionaria para ~8% das mídias e por poucos dias — a decisão voltou ao dono com esse número.
   - **Decisão do dono sobre a mídia (2026-12-01), substitui a (3):** na importação, **baixar automaticamente as mídias de até 7 dias** (pela uazapi, para o Storage, como a mídia ao vivo) e gravar as demais como **"mídia do histórico — arquivo não disponível"**, sem botão. Escolha de implementação (não do dono): da mídia antiga guarda-se o tipo, a legenda, o nome do arquivo e a duração — não a URL nem a chave do WhatsApp (`mediaKey`, `directPath`), que não servem a ninguém depois da janela e decifram o arquivo de quem as tiver. "Pedir ao celular" (`POST /message/history-sync` por conversa) ficou de fora até alguém medir se traz o arquivo.
   - **Implementado em 2026-12-01 (só no fork, sem deploy):** o lote `history` deixou de ser só arquivado.
     - **Entrada:** o leitor (`envelope.ts`) devolve `kind: "history"` só com o cabeçalho. A entrada do canal (`inbound.ts`) abre, uma vez por conexão, a importação em `importacoes_de_historico` (`origem = 'pareamento'`, migration 9730, 90 dias, escopo `todos`). O lote de mensagens fecha a linha do arquivo com `historico_na_fila`; os de conversas, ligações, etiquetas e fim, com `historico_so_arquivado`.
     - **Rodada:** o cron `historico-import` (o da #999, pelo despachante `lib/channels/historico/rodada-por-origem.ts`) anda a importação lote a lote, conversa a conversa, dentro do prazo da chamada. Nunca o dreno de eventos, que é serial e compartilhado com o ao vivo. O código mora em `lib/channels/uazapi/historico.ts` (leitura pura) e `importacao-do-pareamento.ts` (rodada).
     - **Gravação:** cada item passa pelo leitor do ao vivo (`lerMensagemUazapi`) depois de abrir o `content` guardado em texto. A linha é a mesma do ao vivo (`linhaDaMensagemNormalizada`, `linhaDaMensagemDeGrupo`) mais `historico_importado = 'true'` e `importacao_id`, a chave que corta no banco todo efeito de mensagem nova (0760). Contato pela régua do ao vivo (thread do provedor, telefone canônico, identificador opaco); conversa individual pela `fn_upsert_wa_conversation_importada`; a de grupo nasce `closed`, sem dono, no mesmo contato de grupo do ao vivo, e a importação não liga o grupo. A data da conversa criada sobe com o lote mais novo e nunca desce.
     - **Mídia:** até 6 dias (1 de folga sobre os 7 medidos) ganha o ponteiro `uazapi-message:<id>` e vai ao worker de mídia, como a do ao vivo. A mais velha fica sem ponteiro, com `media_status = 'indisponivel'`, e a bolha mostra o aviso comum da mídia sem arquivo do canônico (#6156: "O arquivo não está no CRM. Veja no WhatsApp do celular."). O aviso próprio deste canal saiu na sincronização de 2026-12-15 para não desenhar dois na mesma bolha.
     - **De fora:** reação, eco do envio pela API, status e transmissão, tipo sem suporte (contam em `mensagens_ignoradas`). Quem pediu para ser apagado (`fn_titular_apagado_a_pedido`) perde a conversa individual inteira e, no grupo, só as próprias mensagens.
     - **Fim:** fila vazia e nenhum lote há 5 minutos → `concluida`. Cinco rodadas seguidas com erro → `erro`, e o cron audita `channel.historico_import_failed`.
     - **Achados no caminho, que valem também para o ao vivo:** o pino no formato do WhatsApp (`degreesLatitude`) e o vídeo redondo (`PtvMessage`) caíam como tipo sem suporte.
     - **Limites conhecidos:** a edição cuja original chega num lote posterior não é aplicada; depois de uma rodada que cai entre gravar e firmar o cursor, `mensagens_gravadas` fica abaixo do real (nunca acima, e nenhuma linha se duplica), como na #999; a tela de Conexões ainda não mostra o andamento desta importação (a linha existe e a #999 a mostra só para o canal por QR); a tela de conectar ainda não oferece quantos dias pedir (`history_days`).
     - **O que falta para a instalação de teste:** o deploy desta versão muda o banco (9729 e 9730 pelo baseline) e precisa do OK do dono. Os lotes capturados em 2026-11-30 tinham prazo até 2026-12-07 (o corpo do arquivo de webhooks é esvaziado em 7 dias) e não foram importados antes disso: provar a importação pede parear o número de novo.
   - **Prova:** fixtures sanitizadas de `/chat/find` e `/message/find` reais, teste da rodada com acervo dublado e sabotagem, e uma jornada nova pela tela.
2. **Visto azul por mensagem** (`marcaLidasPorMensagem`, capacidade que o canônico tornou obrigatória em 2026-11): hoje `false` no canal hospedado, porque o adapter não lê `readExternalIds`. A uazapi marca lidas por id (`POST /message/markread`); ligar é implementar e virar `true` na matriz.
3. **Documento de retenção (LGPD):** o critério de aceite pede a retenção da uazapi documentada (mídia 2 dias no CDN; mensagens ~7 dias, medido em 2026-11-27 — ver o item 1) e o aviso de que ela é suboperadora. Não existe documento ainda.
4. **Paridade com o que o canônico já consome** e o canal ainda não implementa: `numeroTemConta` (`/chat/check`), foto/nome do contato (`/chat/details`), agenda (`listPhonebook` via `/contacts/list`), Status (`publishStatus` via `/send/status`), menções em grupo (`participantesDoGrupo` + `mentions` no envio, e a linha em `lib/channels/mencao-em-grupo.ts`), etiquetas do WhatsApp Business (`whatsappLabels`, `listLabels`/`listLabelChats`; o lote `labels` do histórico já chega). Cada um vira `true` na matriz junto com o método. Desde 2026-12 o canônico também marca a CONEXÃO restrita no 463 (`anotarDefeitoDoEnvio`, `envio_restrito_463`); aqui o 463 avisa na Central e segura a mensagem na fila, mas o cartão da conexão ainda não mostra a restrição.
5. **A entrada "responde antes de processar"** (`CANAIS_QUE_RESPONDEM_ANTES`) e o reprocessamento pelo cron `webhook-replay` hoje servem só ao intermediado: estender a este canal, que entrega poucas vezes.
6. **Antes de cada sincronização:** `git fetch upstream && git merge upstream/main`; conferir as listas dos três CHECKs contra a última migration do canônico que os toca (`git grep -l <constraint> upstream/main -- supabase/migrations`) e renumerar a nossa para depois dela; `bash scripts/checar-colisao-de-migration.sh upstream/main` (sem o argumento, mede contra o `main` do fork); o número da jornada (`tests/unit/numero-de-jornada-e-unico.test.ts`); suíte inteira, `pnpm test:db`, `pnpm build`. Na sincronização de 2026-11-26 o git NÃO acusou três encaixes que só os testes pegaram — a migration fora de ordem, o J69 repetido e o follow-up que a fila do 429/463 reagendava — e um quarto (o `metadata` que o ledger lê para a recusa definitiva) só a leitura dos dois lados pegou. Na de 2026-12-12 foram seis: os dois números de migration, a jornada (J75 → J78), o carimbo do claim no cancelamento do 463, a organização em "Liberar a leitura de grupos", o nome do documento em grupo e a tabela de citação por canal (`lib/channels/citacao.ts`) — nesta última nenhum gate acusa canal ausente, porque a lista do teste é escrita à mão (a linha deste canal entrou nela). Na de 2026-12-15, três dias depois, foram oito: o número da migration (9699 → 9729) e o da jornada (J78 → J79) de novo; a lista do arquivo de webhooks, que a 9714 (Loja Integrada) alargou e a nossa migration apagaria (desde então `tests/unit/canal-uazapi-vocabulario.test.ts` compara as três listas da migration com as do baseline); a fila do 429/463, que perdeu o `applySendOutcome` do turno e foi para `lib/agent-engine/agent/fim/desfecho-do-job.ts` (`filaDoCanalNoTurno`); três capacidades novas da matriz (`confirmaAckPorMensagem`, `figurinha`, `notaDeVideo`, todas desligadas aqui); o aviso de mídia sem arquivo do canônico (#6156), que substituiu o nosso para a bolha não desenhar dois; a marca `historico_importado` na linha de grupo; e as chamadas novas de grupos sem a organização. Medir número de migration e de jornada logo antes do push: o canônico os toma em horas.

---

## Referências

- API docs: https://docs.uazapi.com/openapi-bundled.json (v2.4.2)
- Payloads reais: https://github.com/TitoBahe/uazapi-webhook-events-examples
- Os dois relatórios de subagente citados na v1.0 estavam em `/tmp` e foram descartados; a pesquisa da API foi refeita contra o OpenAPI v2.4.2 (seção "Contrato conferido").
- Mapa vivo: `docs/architecture/canal-uazapi.architecture.json`
- Doutrina do seam: `docs/handoffs/HANDOFF-canais-oficial.md`
- Restrição de canal: `docs/doctrine/restricao-de-canal.md`
