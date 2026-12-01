/**
 * A IMPORTAÇÃO DO HISTÓRICO DO PAREAMENTO — o que o celular mandou ao ler o QR.
 *
 * ─── De onde vem ─────────────────────────────────────────────────────────────
 *
 * O webhook arquiva o corpo cru de todo lote `EventType: "history"` em
 * `webhook_events_log` ANTES de qualquer leitura (`_entrada-do-canal.ts`). A
 * entrada do canal (`inbound.ts`) só lê o cabeçalho: o lote de mensagens fecha
 * a linha do arquivo com `historico_na_fila`, e qualquer lote abre (uma vez) a
 * importação desta conexão em `importacoes_de_historico`, com
 * `origem = 'pareamento'`. O ARQUIVO É A FILA: a rodada pega o lote mais antigo
 * `historico_na_fila` da conexão, grava e o fecha `historico_importado`.
 *
 * ─── Quem anda ───────────────────────────────────────────────────────────────
 *
 * O cron `historico-import`, o mesmo da importação por QR (#999), uma rodada por
 * importação `rodando` a cada minuto, dentro do prazo da chamada. Nunca o dreno
 * de eventos: ele é serial e compartilhado com a mídia, o follow-up e as
 * automações do atendimento ao vivo, e 55 lotes de até 766 kB (medido) o
 * prenderiam por minutos logo depois do pareamento.
 *
 * ─── O que a linha importada NÃO faz ─────────────────────────────────────────
 *
 * Nenhum efeito de mensagem nova. A linha é a MESMA que o ao vivo gravaria
 * (`linhaDaMensagemNormalizada`, `linhaDaMensagemDeGrupo`) com
 * `metadata.historico_importado = 'true'`, a chave que a 0760 lê nos gatilhos
 * de `messages`: sem evento (`message.received`, `message.group_received`),
 * sem demanda, sem revisão de contexto. A conversa criada aqui nasce `closed` e
 * sem dono (`fn_upsert_wa_conversation_importada`; a de grupo, igual), então
 * nada entra no rodízio, e a conversa que já existe não é reaberta nem
 * carimbada (`last_message_*`, não lidas). A única escrita numa conversa que
 * já existia é a data, e só para a frente: `last_message_at` sobe até a mais
 * nova importada quando ainda é mais velho que ela — o que só acontece na
 * conversa que a própria importação criou num lote anterior, porque toda
 * conversa do ao vivo tem data posterior ao pareamento.
 *
 * ─── Decisões do dono (PRD 07, 2026-11-30 e 2026-12-01) ─────────────────────
 *
 *  - grupos: todos os que vierem, ligados ou não em Conexões › Grupos. A
 *    importação NÃO liga o grupo: a IA e a entrada ao vivo seguem pela chave;
 *  - ficha só para conversa com mensagem (as 4.786 da lista `chats` ficam de fora);
 *  - mídia de até `DIAS_DA_MIDIA_QUE_AINDA_DESCE` dias: o worker de mídia a
 *    baixa como a do ao vivo; a mais velha fica `media_status = 'indisponivel'`,
 *    sem ponteiro e sem botão (a instância responde 404/500 — medido).
 *
 * ─── O que fica de fora, e onde está escrito ─────────────────────────────────
 *
 * Reação (0 no histórico medido), eco do próprio envio pela API (já está no
 * CRM), status/transmissão e tipo sem suporte contam em `mensagens_ignoradas`.
 * Quem pediu para ser apagado (`fn_titular_apagado_a_pedido`) não volta pela
 * importação: a conversa individual inteira fica de fora, e no grupo só as
 * mensagens dessa pessoa. A edição (136 no histórico medido) muda o texto da
 * original quando ela já foi importada; se a original vier num lote posterior,
 * fica o texto de antes.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { canonicalPhoneBR } from "@/lib/channels/phone-variants";
import { criarIngestDeGrupoDb, linhaDaMensagemDeGrupo } from "@/lib/grupos/ingest";
import { logger } from "@/lib/logger";
import { buscaEmLotes } from "@/lib/supabase/em-lotes";

import { CHANNEL_PROVIDER_UAZAPI } from "../capabilities";
import { MARGEM_PARA_CHAMADA_MS } from "../historico/prazo";
import { ORIGEM_DO_PAREAMENTO } from "../historico/rodada-por-origem";
import type { OpcoesDaRodada, ResultadoDaRodada, StatusDaImportacao } from "../historico/rodada";
import {
  conversaPelaThread,
  linhaDaMensagemNormalizada,
  upsertContact,
  waIdentityFrom,
} from "../zernio/ingest";
import type { ZernioInboundMessage } from "../zernio/webhook";
import {
  conversasDoLote,
  lerLoteDoHistorico,
  midiaAindaDesce,
  type ConversaDoLote,
  type ItemDoHistorico,
} from "./historico";

export { ORIGEM_DO_PAREAMENTO } from "../historico/rodada-por-origem";
/** O lote de mensagens esperando a rodada. É o `error_message` da linha do arquivo. */
export const LOTE_NA_FILA = "historico_na_fila";
export const LOTE_IMPORTADO = "historico_importado";
/** O corpo sumiu (o arquivo esvazia corpos em 7 dias) ou não é lote de mensagens. */
export const LOTE_PERDIDO = "historico_perdido";
/** O lote que não é de mensagens (conversas, ligações, etiquetas, fim): fica só no arquivo. */
export const LOTE_SO_ARQUIVADO = "historico_so_arquivado";
/**
 * Sem lote na fila e sem lote novo há este tempo, a entrega acabou. Medido: os
 * 83 lotes chegaram em ~6 minutos, um a cada poucos segundos — um silêncio de
 * 5 minutos é o fim, não uma pausa. Lote que chegar depois abre outra importação.
 */
export const SILENCIO_QUE_ENCERRA_MS = 5 * 60_000;
/** Os 90 dias que o celular manda quando o connect não diz `history_days`. */
const DIAS_DO_PAREAMENTO = 90;
const BYTES_DE_IDS_POR_CONSULTA = 4096;

const TABELA = "importacoes_de_historico";

// ─── Abrir ────────────────────────────────────────────────────────────────

/**
 * Abre a importação do pareamento desta conexão, se não houver uma rodando.
 * Chamada a cada lote que chega: a primeira abre, as outras acham a aberta (o
 * índice único parcial de `rodando` por conexão recusa a segunda com 23505).
 * Lança em erro de banco: a entrada do canal fecha a linha do arquivo com o
 * erro, e o próximo lote (são dezenas) tenta de novo.
 */
export async function abrirImportacaoDoPareamento(
  admin: SupabaseClient,
  e: { organizationId: string; channelSessionId: string; requestId: string | null },
): Promise<"aberta" | "ja_aberta"> {
  const { data: aberta, error: erroDaLeitura } = await admin
    .from(TABELA)
    .select("id")
    .eq("organization_id", e.organizationId)
    .eq("channel_session_id", e.channelSessionId)
    .eq("status", "rodando")
    .limit(1);
  if (erroDaLeitura) throw new Error(`importacao_do_pareamento_leitura: ${erroDaLeitura.message}`);
  if ((aberta ?? []).length > 0) return "ja_aberta";

  const { error } = await admin.from(TABELA).insert({
    organization_id: e.organizationId,
    channel_session_id: e.channelSessionId,
    status: "rodando",
    dias: DIAS_DO_PAREAMENTO,
    escopo: "todos",
    origem: ORIGEM_DO_PAREAMENTO,
    cursor: e.requestId ? { request_id: e.requestId } : {},
  } as never);
  if ((error as { code?: string } | null)?.code === "23505") return "ja_aberta";
  if (error) throw new Error(`importacao_do_pareamento_abertura: ${error.message}`);
  return "aberta";
}

// ─── O banco que a rodada usa ─────────────────────────────────────────────

export interface ImportacaoDoPareamento {
  id: string;
  organization_id: string;
  channel_session_id: string;
  status: StatusDaImportacao;
  cursor: {
    lote_id?: string | null;
    indice_conversa?: number;
    request_id?: string;
    /** Rodadas seguidas que lançaram. Zera na primeira que grava o cursor. */
    falhas_seguidas?: number;
    trava_ate?: string;
  } | null;
  conversas_feitas: number | null;
  mensagens_gravadas: number | null;
  mensagens_existentes: number | null;
  mensagens_ignoradas: number | null;
  midias_baixadas: number | null;
  midias_indisponiveis: number | null;
}

export interface LoteArquivado {
  id: string;
  rawBody: string;
}

export interface AlvoDaConversa {
  contactId: string;
  conversationId: string;
}

/** As escritas e leituras da rodada. A real é `bancoDoPareamento(admin)`; os testes passam uma em memória. */
export interface BancoDoPareamento {
  lerImportacao(id: string): Promise<ImportacaoDoPareamento | null>;
  /** Grava SÓ se ainda `rodando`. `null` = gravou; senão, o status que a linha tem. */
  salvarImportacao(imp: ImportacaoDoPareamento, patch: Record<string, unknown>): Promise<StatusDaImportacao | null>;
  sessaoAtiva(org: string, sessao: string): Promise<boolean>;
  /** O lote do cursor, se ainda está na fila; senão o mais antigo na fila da conexão. */
  loteDaVez(org: string, sessao: string, loteId: string | null): Promise<LoteArquivado | null>;
  fecharLote(org: string, loteId: string, desfecho: string): Promise<void>;
  /** Quando chegou o lote de histórico mais novo desta conexão (qualquer conteúdo). */
  ultimoLoteEm(org: string, sessao: string): Promise<string | null>;
  titularApagado(org: string, telefone: string | null, lid: string | null): Promise<boolean>;
  conversaIndividual(
    org: string,
    sessao: string,
    chatId: string,
    msg: ZernioInboundMessage,
    ultimaEm: string | null,
  ): Promise<AlvoDaConversa | null>;
  conversaDeGrupo(
    org: string,
    sessao: string,
    chatId: string,
    nome: string | null,
    ultimaEm: string | null,
  ): Promise<AlvoDaConversa>;
  /** `last_message_at` sobe até `quando`, nunca desce. */
  avancarDataDaConversa(org: string, conversationId: string, quando: string): Promise<void>;
  /** Os `external_id` que já existem na organização, com a importação que os gravou (se foi uma). */
  jaGravadas(org: string, externalIds: string[]): Promise<Map<string, string | null>>;
  /** Insere; o que já existia (23505) volta fora de `gravadas`. */
  inserir(linhas: Array<Record<string, unknown>>): Promise<{ gravadas: Array<{ id: string; external_id: string }>; existentes: number }>;
  pedirMidia(org: string, conversationId: string, messageId: string): Promise<void>;
  /** Muda o texto da original JÁ IMPORTADA. Não toca linha do ao vivo, que já recebeu a edição. */
  aplicarEdicao(org: string, sessao: string, externalId: string, body: string | null, quando: string | null): Promise<void>;
}

// ─── A rodada ─────────────────────────────────────────────────────────────

interface Contagem {
  conversas: number;
  gravadas: number;
  existentes: number;
  ignoradas: number;
  midiasPedidas: number;
  midiasIndisponiveis: number;
}

/**
 * Uma rodada: lote a lote, conversa a conversa, até o prazo. O cursor é
 * `{ lote_id, indice_conversa }` e vai ao banco a cada conversa feita — uma
 * rodada que morre refaz no máximo uma conversa, e a linha que ela já tinha
 * gravado é reconhecida pela `importacao_id` (não conta de novo).
 */
/** Rodadas seguidas com erro até a importação parar em `erro` (o cron audita a falha). */
export const FALHAS_SEGUIDAS_QUE_PARAM = 5;

/**
 * A rodada, com o rastro da falha. Erro de banco ou de leitura não derruba a
 * importação na primeira vez (o banco pode ter piscado): a linha guarda o erro e
 * conta a falha, e o cron tenta de novo no minuto seguinte. Na
 * `FALHAS_SEGUIDAS_QUE_PARAM`-ésima seguida, a importação para em `erro` — sem
 * isso, uma falha permanente rodaria a cada minuto até o arquivo esvaziar os
 * corpos, sem ninguém saber. Se nem o rastro grava, o erro sobe ao cron.
 */
export async function rodarRodadaDoPareamento(
  banco: BancoDoPareamento,
  importacaoId: string,
  opcoes: OpcoesDaRodada = {},
): Promise<ResultadoDaRodada> {
  try {
    return await andarImportacao(banco, importacaoId, opcoes);
  } catch (err) {
    const imp = await banco.lerImportacao(importacaoId);
    if (!imp || imp.status !== "rodando") throw err;
    const falhas = (imp.cursor?.falhas_seguidas ?? 0) + 1;
    const parar = falhas >= FALHAS_SEGUIDAS_QUE_PARAM;
    const { trava_ate: _trava, ...cursor } = imp.cursor ?? {};
    const outro = await banco.salvarImportacao(imp, {
      cursor: { ...cursor, falhas_seguidas: falhas },
      erro: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      updated_at: new Date((opcoes.relogio ?? Date.now)()).toISOString(),
      ...(parar ? { status: "erro" } : {}),
    });
    return { status: outro ?? (parar ? "erro" : "rodando"), gravadas: 0, existentes: 0 };
  }
}

async function andarImportacao(
  banco: BancoDoPareamento,
  importacaoId: string,
  opcoes: OpcoesDaRodada,
): Promise<ResultadoDaRodada> {
  const relogio = opcoes.relogio ?? Date.now;
  const imp = await banco.lerImportacao(importacaoId);
  if (!imp) throw new Error("importacao_nao_encontrada");
  if (imp.status === "concluida") return { status: "concluida", gravadas: 0, existentes: 0 };
  if (imp.status !== "rodando") throw new Error("importacao_nao_esta_rodando");
  const org = imp.organization_id;
  const sessao = imp.channel_session_id;

  const conta: Contagem = { conversas: 0, gravadas: 0, existentes: 0, ignoradas: 0, midiasPedidas: 0, midiasIndisponiveis: 0 };
  const cursor = {
    lote_id: imp.cursor?.lote_id ?? null,
    indice_conversa: imp.cursor?.indice_conversa ?? 0,
  };
  const requestId = imp.cursor?.request_id;
  const salvar = (extra: Record<string, unknown> = {}) =>
    banco.salvarImportacao(imp, {
      // O cursor vai INTEIRO: é assim que a trava do cron (`trava_ate`) sai.
      cursor: { ...(requestId ? { request_id: requestId } : {}), ...cursor },
      conversas_feitas: (imp.conversas_feitas ?? 0) + conta.conversas,
      mensagens_gravadas: (imp.mensagens_gravadas ?? 0) + conta.gravadas,
      mensagens_existentes: (imp.mensagens_existentes ?? 0) + conta.existentes,
      mensagens_ignoradas: (imp.mensagens_ignoradas ?? 0) + conta.ignoradas,
      midias_baixadas: (imp.midias_baixadas ?? 0) + conta.midiasPedidas,
      midias_indisponiveis: (imp.midias_indisponiveis ?? 0) + conta.midiasIndisponiveis,
      updated_at: new Date(relogio()).toISOString(),
      ...extra,
    });
  const fim = (status: StatusDaImportacao): ResultadoDaRodada => ({
    status,
    gravadas: conta.gravadas,
    existentes: conta.existentes,
  });
  const semTempo = () => opcoes.prazo !== undefined && opcoes.prazo - relogio() < MARGEM_PARA_CHAMADA_MS;

  if (!(await banco.sessaoAtiva(org, sessao))) {
    // A conexão saiu (arquivada) durante a importação: gravar conversa num canal
    // que o operador removeu a ressuscitaria na inbox sem poder responder.
    const outro = await salvar({ status: "cancelada", erro: "A conexão foi removida antes de a importação terminar." });
    return fim(outro ?? "cancelada");
  }

  const apagados = new Map<string, boolean>();
  const apagado = async (telefone: string | null, lid: string | null): Promise<boolean> => {
    const chave = `${telefone ?? ""}|${lid ?? ""}`;
    if (!telefone && !lid) return false;
    const sabido = apagados.get(chave);
    if (sabido !== undefined) return sabido;
    const resposta = await banco.titularApagado(org, telefone, lid);
    apagados.set(chave, resposta);
    return resposta;
  };
  const agora = new Date(relogio());

  for (;;) {
    if (semTempo()) break;
    const lote = await banco.loteDaVez(org, sessao, cursor.lote_id);
    if (!lote) {
      const ultimo = await banco.ultimoLoteEm(org, sessao);
      const silencio = ultimo ? relogio() - Date.parse(ultimo) : Number.POSITIVE_INFINITY;
      if (silencio < SILENCIO_QUE_ENCERRA_MS) {
        // Ainda chegando: a fila esvaziou mais rápido que a entrega.
        const outro = await salvar();
        return fim(outro ?? "rodando");
      }
      cursor.lote_id = null;
      cursor.indice_conversa = 0;
      const outro = await salvar({ status: "concluida", erro: null });
      return fim(outro ?? "concluida");
    }
    if (lote.id !== cursor.lote_id) {
      cursor.lote_id = lote.id;
      cursor.indice_conversa = 0;
    }

    const leitura = lerLoteDoHistorico(lote.rawBody);
    if (!leitura.ok || leitura.conteudo !== "messages") {
      await banco.fecharLote(org, lote.id, LOTE_PERDIDO);
      cursor.lote_id = null;
      cursor.indice_conversa = 0;
      const outro = await salvar();
      if (outro) return fim(outro);
      continue;
    }
    const conversas = conversasDoLote(leitura.itens);
    // Os ignorados contam uma vez, quando o lote começa (não na retomada).
    if (cursor.indice_conversa === 0) {
      conta.ignoradas += leitura.itens.filter((i) => i.tipo === "ignorado").length;
    }

    while (cursor.indice_conversa < conversas.length) {
      if (semTempo()) {
        const outro = await salvar();
        return fim(outro ?? "rodando");
      }
      const conversa = conversas[cursor.indice_conversa];
      if (conversa) await importarConversa(banco, { imp, conversa, agora, conta, apagado });
      cursor.indice_conversa += 1;
      conta.conversas += 1;
      const outro = await salvar();
      if (outro) return fim(outro);
    }

    // As edições por último: a original pode estar NESTE lote, recém-gravada.
    for (const item of leitura.itens) {
      if (item.tipo !== "edicao") continue;
      await banco.aplicarEdicao(org, sessao, item.evento.externalId, item.evento.body, item.sentAt);
    }
    await banco.fecharLote(org, lote.id, LOTE_IMPORTADO);
    cursor.lote_id = null;
    cursor.indice_conversa = 0;
    const outro = await salvar();
    if (outro) return fim(outro);
  }

  const outro = await salvar();
  return fim(outro ?? "rodando");
}

type MensagemDaConversa = ConversaDoLote["mensagens"][number];

async function importarConversa(
  banco: BancoDoPareamento,
  c: {
    imp: ImportacaoDoPareamento;
    conversa: ConversaDoLote;
    agora: Date;
    conta: Contagem;
    apagado: (telefone: string | null, lid: string | null) => Promise<boolean>;
  },
): Promise<void> {
  const { imp, conversa, conta } = c;
  const org = imp.organization_id;
  const sessao = imp.channel_session_id;

  let alvo: AlvoDaConversa | null;
  let mensagens: MensagemDaConversa[] = conversa.mensagens;
  if (conversa.tipo === "individual") {
    const individuais = mensagens.filter((m): m is Extract<MensagemDaConversa, { tipo: "individual" }> => m.tipo === "individual");
    // A identidade da RECEBIDA, como a do ao vivo: ela traz o identificador
    // opaco do cliente e o nome dele; a enviada pelo celular traz só o telefone.
    const referencia = (individuais.find((m) => m.evento.message.direction === "inbound") ?? individuais[0])?.evento.message;
    if (!referencia) return;
    const telefone = referencia.identity.phone ? canonicalPhoneBR(referencia.identity.phone) : null;
    if (await c.apagado(telefone, referencia.identity.bsuid)) {
      conta.ignoradas += mensagens.length;
      return;
    }
    alvo = await banco.conversaIndividual(org, sessao, conversa.chatId, referencia, conversa.ultimaEm);
    if (!alvo) {
      conta.ignoradas += mensagens.length;
      return;
    }
  } else {
    // No grupo, quem pediu para ser apagado perde as PRÓPRIAS mensagens; o grupo segue.
    const deQuemFica: MensagemDaConversa[] = [];
    for (const m of mensagens) {
      const remetente = m.tipo === "grupo" ? m.evento.entrada.remetente : null;
      const telefone = remetente?.phone ? canonicalPhoneBR(remetente.phone) : null;
      if (remetente && (await c.apagado(telefone, remetente.lid))) conta.ignoradas += 1;
      else deQuemFica.push(m);
    }
    mensagens = deQuemFica;
    if (mensagens.length === 0) return;
    const nome = mensagens.map((m) => (m.tipo === "grupo" ? m.nome : null)).find((n) => n) ?? null;
    alvo = await banco.conversaDeGrupo(org, sessao, conversa.chatId, nome, conversa.ultimaEm);
  }

  const ids = mensagens.map(externalIdDe);
  const jaExistem = await banco.jaGravadas(org, ids);
  const novas: Array<Record<string, unknown>> = [];
  const vistas = new Set<string>();
  for (const m of mensagens) {
    const id = externalIdDe(m);
    if (jaExistem.has(id) || vistas.has(id)) {
      // Gravada por ESTA importação numa rodada que morreu no meio: não conta.
      if (jaExistem.get(id) !== imp.id) conta.existentes += 1;
      continue;
    }
    vistas.add(id);
    novas.push(linhaImportada(m, alvo, imp, c.agora, conta));
  }
  if (novas.length > 0) {
    const { gravadas, existentes } = await banco.inserir(novas);
    conta.gravadas += gravadas.length;
    conta.existentes += existentes;
    const comMidia = new Set(novas.filter((l) => typeof l.media_url === "string").map((l) => l.external_id as string));
    for (const g of gravadas) {
      if (!comMidia.has(g.external_id)) continue;
      await banco.pedirMidia(org, alvo.conversationId, g.id);
      conta.midiasPedidas += 1;
    }
  }
  if (conversa.ultimaEm) await banco.avancarDataDaConversa(org, alvo.conversationId, conversa.ultimaEm);
}

function externalIdDe(m: MensagemDaConversa): string {
  return m.tipo === "individual" ? m.evento.message.externalId : m.evento.entrada.externalId;
}

/**
 * A linha do ao vivo + a marca do histórico. Mídia velha demais para descer
 * perde o ponteiro (o worker não tentaria um 404 cinco vezes) e ganha
 * `media_status = 'indisponivel'`, que a bolha da conversa mostra.
 */
function linhaImportada(
  m: MensagemDaConversa,
  alvo: AlvoDaConversa,
  imp: ImportacaoDoPareamento,
  agora: Date,
  conta: Contagem,
): Record<string, unknown> {
  const base =
    m.tipo === "individual"
      ? linhaDaMensagemNormalizada({
          organizationId: imp.organization_id,
          conversationId: alvo.conversationId,
          contactId: alvo.contactId,
          channelSessionId: imp.channel_session_id,
          msg: m.evento.message,
        })
      : linhaDaMensagemDeGrupo(
          { ...m.evento.entrada, organizationId: imp.organization_id, channelSessionId: imp.channel_session_id },
          alvo,
          [],
          m.evento.entrada.sentAt,
        );
  const temMidia = typeof base.media_url === "string" && base.media_url.length > 0;
  const desce = temMidia && midiaAindaDesce(m.sentAt, agora);
  if (temMidia && !desce) conta.midiasIndisponiveis += 1;
  const { media_url: ponteiro, ...semPonteiro } = base;
  return {
    ...semPonteiro,
    ...(desce ? { media_url: ponteiro } : {}),
    metadata: {
      ...base.metadata,
      historico_importado: "true",
      importacao_id: imp.id,
      ...(temMidia && !desce ? { media_status: "indisponivel" } : {}),
    },
  };
}

// ─── O banco real ─────────────────────────────────────────────────────────

function erroDe(e: unknown): string {
  if (e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string") {
    return (e as { message: string }).message;
  }
  return String(e);
}

/** Implementação real. `admin` é service role: toda consulta filtra `organization_id`. */
export function bancoDoPareamento(admin: SupabaseClient): BancoDoPareamento {
  const grupos = criarIngestDeGrupoDb(admin);
  return {
    async lerImportacao(id) {
      const { data, error } = await admin.from(TABELA).select("*").eq("id", id).maybeSingle();
      if (error) throw new Error(`importacao_leitura: ${erroDe(error)}`);
      return data as ImportacaoDoPareamento | null;
    },

    async salvarImportacao(imp, patch) {
      const { data, error } = await admin
        .from(TABELA)
        .update(patch as never)
        .eq("id", imp.id)
        .eq("organization_id", imp.organization_id)
        .eq("status", "rodando")
        .select("id");
      if (error) throw new Error(`importacao_gravacao: ${erroDe(error)}`);
      if ((data ?? []).length > 0) return null;
      const { data: atual, error: erroDoAtual } = await admin
        .from(TABELA)
        .select("status")
        .eq("id", imp.id)
        .eq("organization_id", imp.organization_id)
        .maybeSingle();
      if (erroDoAtual) throw new Error(`importacao_leitura: ${erroDe(erroDoAtual)}`);
      return (atual as { status?: StatusDaImportacao } | null)?.status ?? "cancelada";
    },

    async sessaoAtiva(org, sessao) {
      const { data, error } = await admin
        .from("channel_sessions")
        .select("id")
        .eq("organization_id", org)
        .eq("id", sessao)
        .eq("provider", CHANNEL_PROVIDER_UAZAPI)
        .is("archived_at", null)
        .maybeSingle();
      if (error) throw new Error(`sessao_leitura: ${erroDe(error)}`);
      return Boolean(data);
    },

    async loteDaVez(org, sessao, loteId) {
      const base = () =>
        admin
          .from("webhook_events_log")
          .select("id, raw_body")
          .eq("organization_id", org)
          .eq("channel_session_id", sessao)
          .eq("provider", CHANNEL_PROVIDER_UAZAPI)
          .eq("error_message", LOTE_NA_FILA);
      if (loteId) {
        const { data, error } = await base().eq("id", loteId).maybeSingle();
        if (error) throw new Error(`lote_leitura: ${erroDe(error)}`);
        if (data) {
          const l = data as { id: string; raw_body: string | null };
          return { id: l.id, rawBody: l.raw_body ?? "" };
        }
      }
      const { data, error } = await base().order("received_at", { ascending: true }).order("id").limit(1);
      if (error) throw new Error(`lote_leitura: ${erroDe(error)}`);
      const l = ((data ?? []) as Array<{ id: string; raw_body: string | null }>)[0];
      return l ? { id: l.id, rawBody: l.raw_body ?? "" } : null;
    },

    async fecharLote(org, loteId, desfecho) {
      const { error } = await admin
        .from("webhook_events_log")
        .update({ error_message: desfecho })
        .eq("organization_id", org)
        .eq("id", loteId)
        .eq("error_message", LOTE_NA_FILA);
      if (error) throw new Error(`lote_fechamento: ${erroDe(error)}`);
    },

    async ultimoLoteEm(org, sessao) {
      const { data, error } = await admin
        .from("webhook_events_log")
        .select("received_at")
        .eq("organization_id", org)
        .eq("channel_session_id", sessao)
        .eq("provider", CHANNEL_PROVIDER_UAZAPI)
        .in("error_message", [LOTE_NA_FILA, LOTE_IMPORTADO, LOTE_PERDIDO, LOTE_SO_ARQUIVADO])
        .order("received_at", { ascending: false })
        .limit(1);
      if (error) throw new Error(`lote_leitura: ${erroDe(error)}`);
      return ((data ?? []) as Array<{ received_at: string }>)[0]?.received_at ?? null;
    },

    async titularApagado(org, telefone, lid) {
      const { data, error } = await admin.rpc("fn_titular_apagado_a_pedido" as never, {
        p_org: org,
        p_telefone: telefone,
        p_lid: lid,
      } as never);
      if (error) throw new Error(`fn_titular_apagado_a_pedido: ${erroDe(error)}`);
      // Resposta que não é sim/não para a rodada: na dúvida, não importa.
      if (typeof data !== "boolean") throw new Error("fn_titular_apagado_a_pedido: resposta sem booleano");
      return data;
    },

    async conversaIndividual(org, sessao, chatId, msg, ultimaEm) {
      // A thread do provedor primeiro, como o ao vivo: se o webhook já ligou
      // esta conversa a um contato, é a MESMA pessoa (`conversaPelaThread`).
      const pelaThread = await conversaPelaThread(admin, org, chatId, sessao);
      if (pelaThread) return { contactId: pelaThread.contact_id, conversationId: pelaThread.id };
      const identidade = waIdentityFrom(msg.identity);
      if (!identidade) return null;
      const contactId = await upsertContact(admin, org, msg, identidade);
      if (!contactId) return null;
      const { data, error } = await admin.rpc("fn_upsert_wa_conversation_importada" as never, {
        p_org: org,
        p_contact: contactId,
        p_session: sessao,
        p_last_message_at: ultimaEm,
      } as never);
      if (error) throw new Error(`fn_upsert_wa_conversation_importada: ${erroDe(error)}`);
      if (!data) throw new Error("fn_upsert_wa_conversation_importada: sem id");
      const conversationId = data as string;
      // A thread do provedor, como o ao vivo grava: sem ela, responder pela
      // conversa importada não acharia o chat.
      const { error: erroDaThread } = await admin
        .from("conversations")
        .update({ provider_conversation_id: chatId })
        .eq("organization_id", org)
        .eq("id", conversationId)
        .is("provider_conversation_id", null);
      if (erroDaThread) throw new Error(`conversa_thread: ${erroDe(erroDaThread)}`);
      return { contactId, conversationId };
    },

    async conversaDeGrupo(org, sessao, chatId, nome, ultimaEm) {
      // O MESMO contato de grupo do ao vivo (um por grupo, `uq_contacts_grupo`):
      // quando alguém ligar o grupo, a entrada ao vivo acha este e se liga nele.
      const contactId = await grupos.criarContatoDoGrupo(org, chatId, nome);
      const chave = () =>
        admin
          .from("conversations")
          .select("id")
          .eq("organization_id", org)
          .eq("contact_id", contactId)
          .eq("channel_session_id", sessao)
          .eq("group_chat_id", chatId)
          .maybeSingle();
      const { data: existente, error: erroDaLeitura } = await chave();
      if (erroDaLeitura) throw new Error(`conversa_de_grupo: ${erroDe(erroDaLeitura)}`);
      if (existente) return { contactId, conversationId: (existente as { id: string }).id };
      // Nasce `closed`, como a individual importada: é passado, não atendimento.
      // A entrada ao vivo de um grupo ligado reabre a conversa fechada
      // (`reabrirSeFechada`) com o episódio novo.
      const { data, error } = await admin
        .from("conversations")
        .insert({
          organization_id: org,
          contact_id: contactId,
          channel_session_id: sessao,
          channel: "whatsapp",
          status: "closed",
          is_group: true,
          group_chat_id: chatId,
          unread_count_for_assignee: 0,
          last_message_at: ultimaEm,
        } as never)
        .select("id")
        .single();
      if (!error) return { contactId, conversationId: (data as { id: string }).id };
      if ((error as { code?: string }).code !== "23505") throw new Error(`conversa_de_grupo: ${erroDe(error)}`);
      const { data: depois, error: erroDepois } = await chave();
      if (erroDepois || !depois) throw new Error(`conversa_de_grupo: ${erroDe(erroDepois ?? error)}`);
      return { contactId, conversationId: (depois as { id: string }).id };
    },

    async avancarDataDaConversa(org, conversationId, quando) {
      const { error } = await admin
        .from("conversations")
        .update({ last_message_at: quando })
        .eq("organization_id", org)
        .eq("id", conversationId)
        .or(`last_message_at.is.null,last_message_at.lt.${quando}`);
      if (error) throw new Error(`conversa_data: ${erroDe(error)}`);
    },

    async jaGravadas(org, externalIds) {
      const { data, error } = await buscaEmLotes(
        [...new Set(externalIds)],
        (lote) =>
          admin
            .from("messages")
            .select("external_id, metadata")
            .eq("organization_id", org)
            .in("external_id", lote),
        { bytesPorLote: BYTES_DE_IDS_POR_CONSULTA },
      );
      if (error) throw new Error(`messages_consulta: ${erroDe(error)}`);
      const mapa = new Map<string, string | null>();
      for (const linha of data as Array<{ external_id: string | null; metadata: Record<string, unknown> | null }>) {
        if (!linha.external_id) continue;
        const importacao = linha.metadata?.importacao_id;
        mapa.set(linha.external_id, typeof importacao === "string" ? importacao : null);
      }
      return mapa;
    },

    async inserir(linhas) {
      // O unique `(organization_id, external_id)` é DEFERRABLE e não serve para
      // `on conflict`: um 23505 no lote (o webhook gravou entre a consulta e o
      // insert) recusa o lote inteiro, e aí cada linha vai sozinha.
      const { data, error } = await admin.from("messages").insert(linhas as never).select("id, external_id");
      if (!error) return { gravadas: (data ?? []) as Array<{ id: string; external_id: string }>, existentes: 0 };
      if ((error as { code?: string }).code !== "23505") throw new Error(`messages_insert: ${erroDe(error)}`);
      const gravadas: Array<{ id: string; external_id: string }> = [];
      let existentes = 0;
      for (const linha of linhas) {
        const { data: uma, error: erroDaUma } = await admin
          .from("messages")
          .insert(linha as never)
          .select("id, external_id")
          .maybeSingle();
        if (!erroDaUma && uma) gravadas.push(uma as { id: string; external_id: string });
        else if ((erroDaUma as { code?: string } | null)?.code === "23505") existentes += 1;
        else throw new Error(`messages_insert: ${erroDe(erroDaUma)}`);
      }
      return { gravadas, existentes };
    },

    async pedirMidia(org, conversationId, messageId) {
      const { error } = await admin.rpc("emit_event" as never, {
        p_event_type: "media.persist_requested",
        p_entity_kind: "message",
        p_entity_id: messageId,
        p_payload: { message_id: messageId, conversation_id: conversationId },
        p_metadata: { source: "historico_do_pareamento" },
        p_organization_id: org,
      } as never);
      // Sem o pedido a mídia fica sem bytes, mas a mensagem está gravada: não
      // vale refazer a conversa inteira por isso.
      if (error) {
        logger.warn("[historico-do-pareamento] pedido da mídia não gravado", {
          organization_id: org,
          message_id: messageId,
          detail: error.message.slice(0, 160),
        });
      }
    },

    async aplicarEdicao(org, sessao, externalId, body, quando) {
      if (body === null) return;
      const { error } = await admin
        .from("messages")
        .update({ body, edited_at: quando ?? new Date().toISOString() })
        .eq("organization_id", org)
        .eq("channel_session_id", sessao)
        .eq("external_id", externalId)
        .eq("metadata->>historico_importado", "true");
      if (error) throw new Error(`messages_edicao: ${erroDe(error)}`);
    },
  };
}

/** Para o cron: a rodada com o banco real. */
export function rodarRodadaDoPareamentoNoBanco(
  admin: SupabaseClient,
  importacaoId: string,
  opcoes: OpcoesDaRodada = {},
): Promise<ResultadoDaRodada> {
  return rodarRodadaDoPareamento(bancoDoPareamento(admin), importacaoId, opcoes);
}

export type { ItemDoHistorico };
