import { z } from "zod";

import type { EntradaDeGrupo } from "@/lib/grupos/ingest";
import { corpoDaLocalizacao, lerLocalizacao } from "@/lib/messaging/localizacao";
import { nomeDeArquivoLimpo } from "@/lib/messaging/media/nome-de-arquivo";
import type { RemetenteDeGrupo } from "@/lib/messaging/remetente-de-grupo";

import type { ZernioInboundMessage } from "../zernio/webhook";
import { estadoDoCanalUazapi, type EstadoDoCanal } from "./estado";

const webhookSchema = z.looseObject({
  EventType: z.string().optional(),
  event: z.unknown().optional(),
  message: z.unknown().optional(),
});

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : null;
const str = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;
export const timestampIso = (value: unknown): string | null => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const milliseconds = value < 10_000_000_000 ? value * 1000 : value;
  if (milliseconds > 8_640_000_000_000_000) return null;
  return new Date(milliseconds).toISOString();
};

export type UazapiWebhookEvent =
  | { kind: "message"; message: ZernioInboundMessage }
  | {
      kind: "status";
      externalIds: string[];
      status: "sent" | "delivered" | "read" | "failed";
      occurredAt: string | null;
    }
  | { kind: "revoked"; externalIds: string[] }
  | {
      kind: "connection";
      status: EstadoDoCanal;
      /**
       * O número da instância, só em dígitos — vem em `owner`, na RAIZ do evento
       * (payload real, `connection-connected.json`), e só vale com o número
       * conectado. `null` quando o evento não traz um número.
       */
      phoneNumber: string | null;
      /** Nome do perfil do WhatsApp, quando o evento o traz. */
      displayName: string | null;
    }
  /** Mensagem de GRUPO: vai para `gravarMensagemDeGrupo`, nunca para o fluxo individual. */
  | { kind: "group"; entrada: EntradaDeGrupoUazapi }
  /** O texto de uma mensagem que JÁ existe mudou (`externalId` é o da original). */
  | { kind: "edited"; externalId: string; body: string | null }
  | { kind: "reaction"; reacao: ReacaoUazapi }
  /** Um lote do histórico do pareamento. Nunca é mensagem nova: vai para a importação. */
  | { kind: "history"; lote: LoteDoHistoricoUazapi }
  | { kind: "ignored"; reason: string };

/**
 * O cabeçalho de um lote `EventType: "history"` (medido em 2026-11-30, PRD 07).
 * `conteudo` é o `event` do lote: `messages`, `chats`, `calls`, `labels` ou
 * `status` (este último com `batchHistoryStatus: "complete"` no fim da entrega).
 * Todos os lotes de um pareamento levam o mesmo `request_id`.
 */
export interface LoteDoHistoricoUazapi {
  requestId: string | null;
  conteudo: string;
  status: string | null;
}

/** A entrada de grupo sem os dois ids que só a rota conhece (organização e sessão). */
export type EntradaDeGrupoUazapi = Omit<EntradaDeGrupo, "organizationId" | "channelSessionId">;

export interface ReacaoUazapi {
  /** Id da PRÓPRIA reação — a chave de idempotência. */
  externalId: string;
  /** Id da mensagem reagida (`message.reaction`). */
  alvoExternalId: string;
  /** `null` = o autor removeu a reação. */
  emoji: string | null;
  /** Quem reagiu, na grafia do canal (o JID do remetente). Só a remoção o lê. */
  author: string;
  direction: "inbound" | "outbound";
  sentAt: string;
}

export type UazapiEnvelopeResult =
  | { ok: true; event: UazapiWebhookEvent }
  | { ok: false; reason: "invalid_json" | "contract_violation" };

/**
 * O desfecho de UMA mensagem, na forma que o ingest compartilhado já aplica.
 *
 * Existe para o ACK não ter caminho próprio: o passo comum recusa rebaixar
 * `read` para `delivered` e carimba `delivered_at`/`read_at` uma vez só (com
 * `read` sem `delivered` antes carimbando os dois). Um UPDATE escrito aqui
 * perderia as duas regras — e foi assim que uma instalação medida ficou com 41
 * entregas no dia sem nenhum `delivered_at`.
 */
export function mensagemDeDesfecho(input: {
  externalId: string;
  status: "sent" | "delivered" | "read" | "failed";
  occurredAt: string | null;
}): ZernioInboundMessage {
  return {
    direction: "outbound",
    kind: "status",
    status: input.status,
    statusAt: input.occurredAt,
    errorReason: input.status === "failed" ? "O WhatsApp informou falha na entrega." : null,
    conversationId: "",
    externalId: input.externalId,
    accountId: null,
    text: null,
    attachments: [],
    sentAt: null,
    identity: { phone: null, bsuid: null, username: null, displayName: null, anchor: null },
    referral: null,
  };
}

/** Lê os eventos documentados sem confiar em campos escolhidos pelo payload. */
export function lerEnvelopeUazapi(rawBody: string): UazapiEnvelopeResult {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  const checked = webhookSchema.safeParse(json);
  if (!checked.success) return { ok: false, reason: "contract_violation" };

  const root = checked.data;
  // ─── HISTÓRICO ──────────────────────────────────────────────────────────
  // Lote do pareamento ou de um pedido de histórico: `EventType: "history"` com
  // `event` dizendo o conteúdo — inclusive `event: "messages"`, com um array
  // `messages` de conversas antigas. Nada ali é mensagem NOVA: ler um lote como
  // `messages` faria a IA responder fala de meses atrás. Sai antes de qualquer
  // outra leitura, para que nenhuma mudança na ordem de `eventName` o alcance.
  // Aqui só o cabeçalho é lido: o corpo fica no arquivo do webhook, e quem o lê
  // mensagem a mensagem é a importação do pareamento (`./historico.ts`).
  if (str(root.EventType) === "history") {
    return {
      ok: true,
      event: {
        kind: "history",
        lote: {
          requestId: str(root.request_id),
          conteudo: str(root.event) ?? "desconhecido",
          status: str(root.batchHistoryStatus),
        },
      },
    };
  }
  const eventName = str(root.EventType) ?? str(obj(root.event)?.Type) ?? str(root.event);
  if (eventName === "messages_update") {
    const inner = obj(root.event);
    return lerAtualizacao({
      ...root,
      ...(inner ?? {}),
      Type: inner?.Type ?? root.type,
      state: inner?.state ?? root.state,
      Timestamp: inner?.Timestamp ?? root.Timestamp,
      MessageIDs: inner?.MessageIDs ?? root.MessageIDs,
    });
  }
  if (eventName === "connection") {
    const instancia = obj(root.instance);
    const status = estadoDoCanalUazapi(instancia?.status);
    if (!status) return { ok: false, reason: "contract_violation" };
    // `owner` é o número do aparelho pareado. Antes de parear vem vazio, e só um
    // evento de número CONECTADO o descreve — o mesmo critério da leitura de estado.
    const digitos = str(root.owner)?.replace(/\D/g, "") ?? "";
    const phoneNumber = status === "WORKING" && digitos.length >= 8 && digitos.length <= 15 ? digitos : null;
    return {
      ok: true,
      event: {
        kind: "connection",
        status,
        phoneNumber,
        displayName: status === "WORKING" ? str(instancia?.profileName) : null,
      },
    };
  }
  if (eventName !== "messages")
    return { ok: true, event: { kind: "ignored", reason: "evento_sem_interesse" } };

  const message = obj(root.message);
  if (!message) return { ok: false, reason: "contract_violation" };
  return lerMensagemUazapi(message, obj(root.chat));
}

/**
 * UMA mensagem do canal (o objeto `message` do evento ao vivo, ou um item do
 * lote de histórico) na forma que a ingestão aplica. `chat` é o objeto `chat`
 * do evento ao vivo; no histórico ele não vem, e quem chama passa só o que o
 * item traz (`wa_chatlid`). Uma regra só para os dois caminhos: é ela que faz o
 * `external_id` do histórico ser o mesmo que o webhook ao vivo grava.
 */
export function lerMensagemUazapi(message: Obj, chat: Obj | null): UazapiEnvelopeResult {
  const externalId = str(message.messageid) ?? str(message.messageId);
  const conversationId = str(message.chatid);
  if (
    !externalId ||
    !conversationId ||
    typeof message.fromMe !== "boolean" ||
    (message.wasSentByApi !== undefined && typeof message.wasSentByApi !== "boolean") ||
    (message.messageType !== undefined && typeof message.messageType !== "string") ||
    (message.messageTimestamp !== undefined &&
      (typeof message.messageTimestamp !== "number" || !Number.isFinite(message.messageTimestamp))) ||
    (message.sender_pn !== undefined && message.sender_pn !== null && typeof message.sender_pn !== "string") ||
    (message.sender_lid !== undefined && message.sender_lid !== null && typeof message.sender_lid !== "string")
  )
    return { ok: false, reason: "contract_violation" };

  // A configuração exclui envios originados pela API. Reforçamos aqui para
  // evitar loops mesmo se o servidor remoto ignorar o filtro.
  if (message.fromMe === true && message.wasSentByApi === true) {
    return { ok: true, event: { kind: "ignored", reason: "eco_da_api" } };
  }

  const outbound = message.fromMe === true;
  const direction = outbound ? "outbound" : "inbound";
  const sentAt = timestampIso(message.messageTimestamp ?? message.timestamp);
  const messageType = (str(message.messageType) ?? "text").toLowerCase();
  const content = obj(message.content);
  // Texto vem em `text` e, no texto simples, também como `content` string;
  // legenda de mídia vem em `text` ou `content.caption`.
  const text =
    str(message.text) ??
    str(content?.text) ??
    str(content?.caption) ??
    (typeof message.content === "string" ? str(message.content) : null);

  // ─── EDIÇÃO ─────────────────────────────────────────────────────────────
  // Chega como mensagem NOVA (outro `messageid`) com `edited` apontando para a
  // original e o texto já editado (payload real, `messages-*-editada.json`).
  // Gravá-la como mensagem duplicaria a fala na conversa; ela muda a original.
  const editada = str(message.edited);
  if (editada) return { ok: true, event: { kind: "edited", externalId: editada, body: text } };

  // ─── REAÇÃO ─────────────────────────────────────────────────────────────
  // `reaction` é o id da mensagem reagida e `text` o emoji (vazio = removeu).
  // Vale também dentro de grupo: o alvo diz a conversa, e quem grava é o módulo
  // único de reação (`lib/channels/reacao.ts`).
  const alvo = str(message.reaction);
  if (alvo) {
    return {
      ok: true,
      event: {
        kind: "reaction",
        reacao: {
          externalId,
          alvoExternalId: alvo,
          emoji: str(message.text),
          author: str(message.sender) ?? str(message.sender_lid) ?? str(message.sender_pn) ?? "",
          direction,
          sentAt: sentAt ?? new Date().toISOString(),
        },
      },
    };
  }

  const location =
    messageType.includes("location")
      ? lerLocalizacao(pinoDoWhatsApp(obj(content?.location) ?? content))
      : null;
  const tipoDaMidia = location ? null : tipoDeAnexo(messageType, str(message.mediaType));
  // Não persiste URL remota arbitrária do webhook: o adapter busca pela API
  // autenticada usando o ID validado da mensagem.
  const referenciaDaMidia = tipoDaMidia ? `uazapi-message:${encodeURIComponent(externalId)}` : null;

  // Enquete, contato, protocolo (apagamento) e o que o transporte inventar
  // depois chegam sem texto, sem mídia e sem pino. Gravar isso criaria uma linha
  // vazia; o evento cru segue no arquivo de webhooks para reprocessar quando o
  // tipo ganhar suporte.
  if (!text && !location && !referenciaDaMidia) {
    return { ok: true, event: { kind: "ignored", reason: "tipo_sem_suporte" } };
  }

  // ─── GRUPO ──────────────────────────────────────────────────────────────
  // A conversa é do GRUPO (`chatid` @g.us) e quem escreveu é participante, não
  // contato. Antes daqui o evento seguia para o fluxo individual: o participante
  // virava contato, a conversa nascia 1:1 e a IA podia responder dentro do grupo.
  if (message.isGroup === true || conversationId.endsWith("@g.us")) {
    return {
      ok: true,
      event: {
        kind: "group",
        entrada: {
          groupChatId: conversationId,
          direction,
          externalId,
          type: location ? "location" : (tipoDaMidia ?? "text"),
          body: text ?? (location ? corpoDaLocalizacao(location) : null),
          mediaUrl: referenciaDaMidia,
          mediaMime: str(content?.mimetype),
          temMidia: referenciaDaMidia !== null,
          // O nome original do documento, como na conversa individual (#2613).
          nomeDoArquivo: referenciaDaMidia ? nomeDeArquivoLimpo(content?.fileName) : null,
          sentAt: sentAt ?? new Date().toISOString(),
          // `fromMe`: quem escreveu é o dono do número — o nome no evento é o da loja.
          remetente: outbound ? null : remetenteDoGrupo(message),
          rawType: str(message.messageType),
        },
      },
    };
  }

  // ─── QUEM É O CLIENTE ───────────────────────────────────────────────────
  // Na RECEBIDA é o remetente (`sender_pn`/`sender_lid`). Na ENVIADA PELO
  // CELULAR do dono, `sender*` são do PRÓPRIO número da empresa (payload real,
  // `messages-outbound-pelo-celular.json`): o cliente é o chat — `chatid` traz o
  // telefone e `chat.wa_chatlid` o identificador opaco. Ler `sender*` ali criava
  // um contato com o número da empresa, ou gravava esse número num cliente
  // conhecido só pelo identificador opaco.
  const senderJid = str(message.sender) ?? str(message.sender_lid);
  const pnJid = outbound
    ? conversationId.includes("@lid")
      ? null
      : conversationId
    : (str(message.sender_pn) ?? (senderJid && !senderJid.includes("@lid") ? senderJid : null));
  const lidJid = outbound
    ? conversationId.includes("@lid")
      ? conversationId
      : str(chat?.wa_chatlid)
    : (str(message.sender_lid) ?? (senderJid?.includes("@lid") ? senderJid : null));
  const phoneDigits = pnJid?.replace(/@.*$/, "").replace(/\D/g, "") ?? "";
  const phone = phoneDigits.length >= 8 ? `+${phoneDigits}` : null;
  const lid = lidJid?.replace(/@lid$/, "") ?? null;
  const anchor = lid
    ? ({ kind: "bsuid", value: lid } as const)
    : phone
      ? ({ kind: "phone", value: phone } as const)
      : null;
  // O nome do evento é o de quem ESCREVEU: na enviada pelo celular é o da loja.
  const displayName = outbound
    ? (str(chat?.wa_contactName) ?? str(chat?.wa_name))
    : str(message.senderName);

  return {
    ok: true,
    event: {
      kind: "message",
      message: {
        direction,
        kind: "message",
        conversationId,
        externalId,
        accountId: null,
        text,
        attachments:
          tipoDaMidia && referenciaDaMidia
            ? [
                {
                  type: tipoDaMidia,
                  url: referenciaDaMidia,
                  // O nome original do documento (#2613); sem ele, a chave nem entra.
                  ...(str(content?.fileName) ? { filename: str(content?.fileName) } : {}),
                },
              ]
            : [],
        sentAt,
        ...(location ? { location } : {}),
        identity: {
          phone,
          bsuid: lid,
          username: null,
          displayName,
          anchor,
        },
        referral: null,
      },
    },
  };
}

/**
 * O pino na grafia do WhatsApp (`degreesLatitude`/`degreesLongitude`, o que o
 * `content` do lote de histórico traz — fixture `history-messages-lote-a`) vira a
 * grafia que `lerLocalizacao` lê. Sem isto, todo pino do canal caía em
 * `tipo_sem_suporte` e a localização do cliente não entrava.
 */
function pinoDoWhatsApp(conteudo: Obj | null): Obj | null {
  if (!conteudo) return null;
  return {
    ...conteudo,
    latitude: conteudo.latitude ?? conteudo.degreesLatitude,
    longitude: conteudo.longitude ?? conteudo.degreesLongitude,
  };
}

/**
 * Quem escreveu no grupo, na forma de `group_sender` — `+E164` e o identificador
 * opaco só em dígitos (`remetenteDeGrupoSchema`). Fora do formato vira `null` no
 * campo, e o grupo grava a mensagem mesmo assim ("Participante" na tela).
 */
function remetenteDoGrupo(message: Obj): RemetenteDeGrupo | null {
  const digitos = (valor: string | null) => valor?.replace(/@.*$/, "").replace(/\D/g, "") ?? "";
  const pn = digitos(str(message.sender_pn));
  const lidBruto = str(message.sender_lid) ?? (str(message.sender)?.endsWith("@lid") ? str(message.sender) : null);
  const lid = digitos(lidBruto);
  const nome = str(message.senderName)?.slice(0, 200) ?? null;
  const remetente: RemetenteDeGrupo = {
    name: nome,
    phone: pn.length >= 8 && pn.length <= 15 ? `+${pn}` : null,
    lid: lid.length >= 5 && lid.length <= 40 ? lid : null,
  };
  return remetente.name || remetente.phone || remetente.lid ? remetente : null;
}

function lerAtualizacao(value: unknown): UazapiEnvelopeResult {
  const event = obj(value);
  if (!event) return { ok: false, reason: "contract_violation" };
  const rawIds = event.MessageIDs ?? event.messageIds ?? event.messageids;
  const ids = Array.isArray(rawIds) && rawIds.every((id) => typeof id === "string")
    ? rawIds.filter((id): id is string => id.trim().length > 0)
    : [];
  if (ids.length === 0) return { ok: false, reason: "contract_violation" };

  // Em grupo o recibo vem POR PARTICIPANTE (`Type: "GroupReceipts"`, com
  // `Receipts[].state`), sem `state` no evento — medido ao vivo em 2026-11-19.
  // Vale o mais avançado da lista, a régua do canal por QR (o tique anda no
  // primeiro aviso de qualquer participante); o banco só deixa andar para a frente.
  const recibo = reciboMaisAvancado(event.Receipts);
  const rawStatus = (str(event.state) ?? recibo?.estado ?? str(event.Type) ?? str(event.Status) ?? "").toLowerCase();
  // Apagar para todos gera `messages_update` com o estado "Deleted" (contrato da
  // API). É o único desfecho que não é tique: a linha continua, marcada apagada.
  if (rawStatus.includes("delet")) return { ok: true, event: { kind: "revoked", externalIds: ids } };
  // Recibo que PARTIU do nosso próprio número (`IsFromMe`) é a leitura, no
  // celular do operador, de uma mensagem que RECEBEMOS. Os ids são de linhas
  // inbound: aplicar o tique ali marcaria como "lida" uma mensagem do cliente.
  if (event.IsFromMe === true) return { ok: true, event: { kind: "ignored", reason: "recibo_proprio" } };
  const status = rawStatus.includes("read") || rawStatus.includes("played")
    ? "read"
    : rawStatus.includes("fail")
      ? "failed"
      : rawStatus.includes("deliver")
        ? "delivered"
        : rawStatus === "sent"
          ? "sent"
        : null;
  const occurredAt = timestampIso(event.Timestamp ?? event.timestamp ?? recibo?.timestamp);
  return status
    ? { ok: true, event: { kind: "status", externalIds: ids, status, occurredAt } }
    : { ok: true, event: { kind: "ignored", reason: "estado_sem_interesse" } };
}

const ORDEM_DO_RECIBO: readonly [RegExp, number][] = [
  [/read|played/, 2],
  [/deliver/, 1],
];

/** O recibo de participante mais avançado (lida > entregue), ou `null` sem nenhum conhecido. */
function reciboMaisAvancado(value: unknown): { estado: string; timestamp: unknown } | null {
  if (!Array.isArray(value)) return null;
  let melhor: { estado: string; timestamp: unknown; peso: number } | null = null;
  for (const item of value) {
    const recibo = obj(item);
    const estado = str(recibo?.state);
    if (!recibo || !estado) continue;
    const peso = ORDEM_DO_RECIBO.find(([padrao]) => padrao.test(estado.toLowerCase()))?.[1] ?? 0;
    if (peso > 0 && (!melhor || peso > melhor.peso)) melhor = { estado, timestamp: recibo.timestamp, peso };
  }
  return melhor ? { estado: melhor.estado, timestamp: melhor.timestamp } : null;
}

/**
 * Só o que a API sabe devolver como arquivo vira anexo; qualquer outro tipo é
 * texto (ou nada). O oposto — "desconhecido é documento" — fabricava um anexo
 * que `POST /message/download` não consegue baixar para reação, enquete e afins.
 * `mediaType` (`ptt`, `image`…) vem pronto no evento e vale mais que o nome do tipo.
 */
function tipoDeAnexo(type: string, mediaType: string | null): string | null {
  const dica = `${mediaType?.toLowerCase() ?? ""} ${type}`;
  if (dica.includes("sticker")) return "sticker";
  if (dica.includes("image")) return "image";
  // `PtvMessage` é o vídeo redondo (28 no histórico medido em 2026-11-30): é
  // vídeo, e o download da API o entrega como tal. `ptt` (áudio) fica abaixo.
  if (dica.includes("video") || dica.includes("ptv")) return "video";
  if (dica.includes("audio") || dica.includes("ptt")) return "audio";
  if (dica.includes("document")) return "document";
  return null;
}
