/**
 * O LOTE DO HISTÓRICO DO PAREAMENTO, lido mensagem a mensagem. Função pura: não
 * toca em banco nem em rede.
 *
 * Ao ler o QR, o celular manda à instância até 90 dias de conversa, e ela os
 * repassa ao webhook em lotes `EventType: "history"` (medido em 2026-11-30, PRD
 * 07: 83 lotes em ~6 minutos, 22.012 mensagens em 339 conversas, grupo junto).
 * A instância guarda só ~7 dias, então o lote é a ÚNICA cópia do resto.
 *
 * Cada item passa pelo MESMO leitor do evento ao vivo (`lerMensagemUazapi`):
 * é isso que faz o `external_id` importado ser o que o webhook grava, e a unique
 * `(organization_id, external_id)` recusar a mensagem que já entrou ao vivo.
 * A única diferença de forma medida: no histórico o `content` é um JSON
 * GUARDADO EM TEXTO (`"{\"URL\":...}"`), e no ao vivo é objeto. Sem abri-lo,
 * a legenda, o tipo do arquivo e o nome do documento se perdem.
 */
import { lerMensagemUazapi, timestampIso, type UazapiWebhookEvent } from "./envelope";

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : null;
const str = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

/**
 * Até quantos dias de idade a mídia ainda desce pela instância.
 *
 * Medido em 2026-11-30, ~1 h depois do pareamento (`POST /message/download`
 * em 28 mídias do histórico): até 7 dias → arquivo entregue; 9, 12 e 16 dias →
 * 404; ~3 a 4 semanas → 500. A janela é a retenção de ~7 dias da instância,
 * contada da data da MÍDIA. Seis, e não sete: o download roda depois da
 * importação (worker de mídia, com novas tentativas), e uma mídia de 6 dias e
 * 23 h pedida perto da borda morreria em 404 depois de cinco tentativas, com
 * aviso de evento morto na Central para um arquivo que já se sabia perdido.
 */
export const DIAS_DA_MIDIA_QUE_AINDA_DESCE = 6;

export type ItemDoHistorico =
  | { tipo: "individual"; chatId: string; sentAt: string | null; evento: Extract<UazapiWebhookEvent, { kind: "message" }> }
  | {
      tipo: "grupo";
      chatId: string;
      sentAt: string | null;
      evento: Extract<UazapiWebhookEvent, { kind: "group" }>;
      /** O nome do grupo (`groupName`): o evento ao vivo não o traz, o histórico traz. */
      nome: string | null;
    }
  | { tipo: "edicao"; chatId: string | null; sentAt: string | null; evento: Extract<UazapiWebhookEvent, { kind: "edited" }> }
  /** Reação, eco do próprio envio pela API, tipo sem suporte e item fora do contrato. */
  | { tipo: "ignorado"; chatId: string | null; motivo: string };

export type LeituraDoLote =
  | { ok: true; requestId: string | null; conteudo: string; itens: ItemDoHistorico[] }
  | { ok: false; motivo: "json_invalido" | "nao_e_historico" };

/**
 * O `content` do histórico vem como texto com JSON dentro. Só objeto vira
 * objeto: um texto puro que por acaso parseia (`"123"`, `"true"`) continua texto.
 */
export function abrirConteudo(item: Obj): Obj {
  const conteudo = item.content;
  if (typeof conteudo !== "string") return item;
  const aparado = conteudo.trim();
  if (!aparado.startsWith("{")) return item;
  try {
    const aberto = obj(JSON.parse(aparado));
    return aberto ? { ...item, content: aberto } : item;
  } catch {
    return item;
  }
}

/** Lê o corpo cru de UM lote. Lote que não é de mensagens volta com `itens` vazio. */
export function lerLoteDoHistorico(rawBody: string): LeituraDoLote {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return { ok: false, motivo: "json_invalido" };
  }
  const raiz = obj(json);
  if (!raiz || str(raiz.EventType) !== "history") return { ok: false, motivo: "nao_e_historico" };
  const conteudo = str(raiz.event) ?? "desconhecido";
  const requestId = str(raiz.request_id);
  if (conteudo !== "messages" || !Array.isArray(raiz.messages)) {
    return { ok: true, requestId, conteudo, itens: [] };
  }
  return { ok: true, requestId, conteudo, itens: raiz.messages.map(lerItem) };
}

function lerItem(bruto: unknown): ItemDoHistorico {
  const item = obj(bruto);
  if (!item) return { tipo: "ignorado", chatId: null, motivo: "item_fora_do_contrato" };
  const chatId = str(item.chatid);
  // Status (stories) e canal de transmissão não são conversa com cliente: sem
  // este corte, quem postou um status virava ficha com uma conversa de mentira.
  if (chatId && /@(broadcast|newsletter)$/.test(chatId)) {
    return { tipo: "ignorado", chatId, motivo: "status_ou_transmissao" };
  }
  // No histórico não há objeto `chat`: o identificador opaco da conversa vem no
  // próprio item (`chatlid`). É o que o leitor usa na mensagem ENVIADA pelo
  // celular, em que `sender*` são do número da empresa.
  const lido = lerMensagemUazapi(abrirConteudo(item), { wa_chatlid: item.chatlid });
  if (!lido.ok) return { tipo: "ignorado", chatId, motivo: "item_fora_do_contrato" };
  const evento = lido.event;
  switch (evento.kind) {
    case "message":
      return { tipo: "individual", chatId: evento.message.conversationId, sentAt: evento.message.sentAt, evento };
    case "group":
      return {
        tipo: "grupo",
        chatId: evento.entrada.groupChatId,
        sentAt: evento.entrada.sentAt,
        evento,
        nome: str(item.groupName)?.slice(0, 200) ?? null,
      };
    case "edited":
      // A hora da edição é a da própria mensagem que a carrega.
      return { tipo: "edicao", chatId, sentAt: timestampIso(item.messageTimestamp), evento };
    case "ignored":
      return { tipo: "ignorado", chatId, motivo: evento.reason };
    default:
      // Reação (0 no histórico medido) e qualquer forma que o leitor ao vivo
      // ganhe depois: não é fala a importar.
      return { tipo: "ignorado", chatId, motivo: evento.kind };
  }
}

/** A mídia desta idade ainda desce? Sem data, não: pedir seria apostar num 404. */
export function midiaAindaDesce(sentAt: string | null, agora: Date): boolean {
  if (!sentAt) return false;
  const quando = Date.parse(sentAt);
  if (!Number.isFinite(quando)) return false;
  return agora.getTime() - quando <= DIAS_DA_MIDIA_QUE_AINDA_DESCE * 86_400_000;
}

export interface ConversaDoLote {
  chatId: string;
  tipo: "individual" | "grupo";
  /** Na ordem do lote. */
  mensagens: Array<Extract<ItemDoHistorico, { tipo: "individual" | "grupo" }>>;
  /** A mais nova do lote nesta conversa: é a data com que a conversa nasce. */
  ultimaEm: string | null;
}

/**
 * As mensagens do lote agrupadas por conversa, na ordem em que cada conversa
 * aparece pela primeira vez. É a unidade da rodada: o cursor anda de conversa
 * em conversa dentro do lote.
 */
export function conversasDoLote(itens: ItemDoHistorico[]): ConversaDoLote[] {
  const porChat = new Map<string, ConversaDoLote>();
  for (const item of itens) {
    if (item.tipo !== "individual" && item.tipo !== "grupo") continue;
    let conversa = porChat.get(item.chatId);
    if (!conversa) {
      conversa = { chatId: item.chatId, tipo: item.tipo, mensagens: [], ultimaEm: null };
      porChat.set(item.chatId, conversa);
    }
    conversa.mensagens.push(item);
    if (item.sentAt && (!conversa.ultimaEm || item.sentAt > conversa.ultimaEm)) conversa.ultimaEm = item.sentAt;
  }
  return [...porChat.values()];
}
