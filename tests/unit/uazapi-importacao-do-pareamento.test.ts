/**
 * A rodada da importação do histórico do pareamento (PRD 07), sobre os lotes
 * REAIS sanitizados de 2026-11-30 e um banco em memória com as regras de que o
 * desfecho depende: a unique `(organization_id, external_id)`, a fila no
 * arquivo do webhook (`historico_na_fila`) e a gravação da importação só
 * enquanto ela está `rodando`.
 *
 * A interface do banco NÃO tem efeito de mensagem nova — IA, demanda, carimbo
 * da conversa, rodízio. O que se prova aqui é o que a rodada grava e o que ela
 * deixa de fora; que a linha gravada não dispara nada é do banco (0760,
 * `tests/invariants/historico-importado-nao-dispara.test.ts`), pela marca que
 * o primeiro teste cobra em TODA linha.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { canonicalPhoneBR } from "@/lib/channels/phone-variants";
import { CHAVE_DO_NOME_NA_METADATA } from "@/lib/messaging/media/nome-de-arquivo";
import {
  FALHAS_SEGUIDAS_QUE_PARAM,
  LOTE_IMPORTADO,
  LOTE_NA_FILA,
  LOTE_PERDIDO,
  rodarRodadaDoPareamento,
  SILENCIO_QUE_ENCERRA_MS,
  type BancoDoPareamento,
  type ImportacaoDoPareamento,
} from "@/lib/channels/uazapi/importacao-do-pareamento";

const fixture = (nome: string) => readFileSync(join(__dirname, "../fixtures/uazapi", `${nome}.json`), "utf8");

const ORG = "org-1";
const SESSAO = "sess-1";
const IMP = "imp-1";
/** Cinco dias e pouco depois do áudio de grupo de 25/11 — o único dentro da janela de 6 dias. */
const AGORA = Date.parse("2026-12-01T00:00:00.000Z");

type Linha = Record<string, unknown> & { metadata: Record<string, unknown> };

interface Lote {
  id: string;
  rawBody: string;
  error_message: string;
  received_at: string;
}

function bancoEmMemoria() {
  const importacao: ImportacaoDoPareamento = {
    id: IMP,
    organization_id: ORG,
    channel_session_id: SESSAO,
    status: "rodando",
    cursor: { request_id: "id-de-teste-1" },
    conversas_feitas: 0,
    mensagens_gravadas: 0,
    mensagens_existentes: 0,
    mensagens_ignoradas: 0,
    midias_baixadas: 0,
    midias_indisponiveis: 0,
  };
  const estado = {
    importacao,
    sessaoAtiva: true,
    lotes: [] as Lote[],
    mensagens: new Map<string, Linha>(),
    conversas: new Map<string, { contactId: string; conversationId: string; last_message_at: string | null; grupo: boolean; nome: string | null }>(),
    apagados: new Set<string>(),
    pedidosDeMidia: [] as string[],
    /** Falha forçada na gravação da importação: depois de N gravações, lança. */
    falharDepoisDe: null as number | null,
    gravacoes: 0,
  };
  let seq = 0;

  const conversa = (chatId: string, grupo: boolean, ultimaEm: string | null, nome: string | null) => {
    let c = estado.conversas.get(chatId);
    if (!c) {
      c = { contactId: `contato-${chatId}`, conversationId: `conversa-${chatId}`, last_message_at: ultimaEm, grupo, nome };
      estado.conversas.set(chatId, c);
    }
    return { contactId: c.contactId, conversationId: c.conversationId };
  };

  const banco: BancoDoPareamento = {
    async lerImportacao(id) {
      return id === estado.importacao.id ? structuredClone(estado.importacao) : null;
    },
    async salvarImportacao(imp, patch) {
      estado.gravacoes += 1;
      if (estado.falharDepoisDe !== null && estado.gravacoes > estado.falharDepoisDe) {
        throw new Error("importacao_gravacao: queda simulada");
      }
      if (estado.importacao.status !== "rodando") return estado.importacao.status;
      Object.assign(estado.importacao, structuredClone(patch));
      return null;
    },
    async sessaoAtiva() {
      return estado.sessaoAtiva;
    },
    async loteDaVez(_org, _sessao, loteId) {
      const fila = estado.lotes
        .filter((l) => l.error_message === LOTE_NA_FILA)
        .sort((a, b) => a.received_at.localeCompare(b.received_at));
      const doCursor = loteId ? fila.find((l) => l.id === loteId) : undefined;
      const l = doCursor ?? fila[0];
      return l ? { id: l.id, rawBody: l.rawBody } : null;
    },
    async fecharLote(_org, loteId, desfecho) {
      const l = estado.lotes.find((x) => x.id === loteId && x.error_message === LOTE_NA_FILA);
      if (l) l.error_message = desfecho;
    },
    async ultimoLoteEm() {
      return estado.lotes.map((l) => l.received_at).sort().at(-1) ?? null;
    },
    async titularApagado(_org, telefone, lid) {
      return Boolean((telefone && estado.apagados.has(telefone)) || (lid && estado.apagados.has(lid)));
    },
    async conversaIndividual(_org, _sessao, chatId, _msg, ultimaEm) {
      return conversa(chatId, false, ultimaEm, null);
    },
    async conversaDeGrupo(_org, _sessao, chatId, nome, ultimaEm) {
      return conversa(chatId, true, ultimaEm, nome);
    },
    async avancarDataDaConversa(_org, conversationId, quando) {
      for (const c of estado.conversas.values()) {
        if (c.conversationId === conversationId && (!c.last_message_at || c.last_message_at < quando)) {
          c.last_message_at = quando;
        }
      }
    },
    async jaGravadas(_org, ids) {
      const mapa = new Map<string, string | null>();
      for (const id of ids) {
        const m = estado.mensagens.get(id);
        if (m) mapa.set(id, typeof m.metadata.importacao_id === "string" ? m.metadata.importacao_id : null);
      }
      return mapa;
    },
    async inserir(linhas) {
      const gravadas: Array<{ id: string; external_id: string }> = [];
      let existentes = 0;
      for (const linha of linhas) {
        const externalId = linha.external_id as string;
        if (estado.mensagens.has(externalId)) {
          existentes += 1;
          continue;
        }
        const id = `msg-${++seq}`;
        estado.mensagens.set(externalId, { ...(structuredClone(linha) as Linha), id });
        gravadas.push({ id, external_id: externalId });
      }
      return { gravadas, existentes };
    },
    async pedirMidia(_org, _conversa, messageId) {
      estado.pedidosDeMidia.push(messageId);
    },
    async aplicarEdicao(_org, _sessao, externalId, body, quando) {
      const m = estado.mensagens.get(externalId);
      if (!m || m.metadata.historico_importado !== "true" || body === null) return;
      m.body = body;
      m.edited_at = quando;
    },
  };
  return { banco, estado };
}

const lote = (id: string, rawBody: string, minutosAtras: number): Lote => ({
  id,
  rawBody,
  error_message: LOTE_NA_FILA,
  received_at: new Date(AGORA - minutosAtras * 60_000).toISOString(),
});

let banco: BancoDoPareamento;
let estado: ReturnType<typeof bancoEmMemoria>["estado"];
beforeEach(() => {
  ({ banco, estado } = bancoEmMemoria());
});
const rodar = (opcoes: { prazo?: number; relogio?: () => number } = {}) =>
  rodarRodadaDoPareamento(banco, IMP, { relogio: () => AGORA, ...opcoes });

describe("o lote do pareamento vira histórico", () => {
  beforeEach(() => {
    estado.lotes.push(lote("lote-a", fixture("history-messages-lote-a"), 30), lote("lote-b", fixture("history-messages-lote-b"), 29));
  });

  it("grava as 29 mensagens com fala, marca TODA linha como histórico e fecha os dois lotes", async () => {
    const r = await rodar();
    // O lote B repete uma mensagem do A (medido: 42 repetidas em 22.012). Ela
    // não é gravada de novo nem conta como "existente": existente é o que
    // chegou ao CRM por OUTRO caminho, e esta é a mesma importação.
    expect(r).toEqual({ status: "concluida", gravadas: 29, existentes: 0 });
    expect(estado.mensagens.size).toBe(29);
    expect(estado.importacao).toMatchObject({
      status: "concluida",
      conversas_feitas: 22,
      mensagens_gravadas: 29,
      mensagens_existentes: 0,
      mensagens_ignoradas: 6,
      cursor: { request_id: "id-de-teste-1", lote_id: null, indice_conversa: 0 },
    });
    expect(estado.lotes.map((l) => l.error_message)).toEqual([LOTE_IMPORTADO, LOTE_IMPORTADO]);
    for (const m of estado.mensagens.values()) {
      expect(m.metadata).toMatchObject({ historico_importado: "true", importacao_id: IMP });
      expect(m.sent_via).toBe("external_device");
    }
  });

  it("a mídia de até 6 dias desce pelo worker; a mais velha fica sem ponteiro e `indisponivel`", async () => {
    await rodar();
    const audioRecente = estado.mensagens.get("TEST_HIST_0026");
    expect(audioRecente).toMatchObject({ type: "audio", media_url: "uazapi-message:TEST_HIST_0026" });
    expect(audioRecente?.metadata.media_status).toBeUndefined();
    expect(estado.pedidosDeMidia).toEqual([audioRecente?.id]);

    const fotoVelha = estado.mensagens.get("TEST_HIST_0015");
    expect(fotoVelha).toMatchObject({ type: "image", media_mime: "image/jpeg", metadata: { media_status: "indisponivel" } });
    expect(fotoVelha).not.toHaveProperty("media_url");
    const documento = estado.mensagens.get("TEST_HIST_0006");
    expect(documento?.metadata).toMatchObject({
      media_status: "indisponivel",
      [CHAVE_DO_NOME_NA_METADATA]: "arquivo-de-teste-13.docx",
    });
    expect(documento).not.toHaveProperty("media_url");

    expect(estado.importacao).toMatchObject({ midias_baixadas: 1, midias_indisponiveis: 10 });
  });

  it("grupo entra com o nome, ligado ou não, e a conversa nasce com a data da mais nova", async () => {
    await rodar();
    expect(estado.conversas.get("120363000000000005@g.us")).toMatchObject({
      grupo: true,
      nome: "Nome de teste 9",
      last_message_at: "2026-09-24T13:40:30.000Z",
    });
    expect(estado.conversas.get("15555550006@s.whatsapp.net")).toMatchObject({
      grupo: false,
      last_message_at: "2026-11-17T15:06:40.000Z",
    });
  });

  it("a mensagem que o ao vivo já gravou conta como existente e não é tocada", async () => {
    estado.mensagens.set("TEST_HIST_0022", { id: "ao-vivo", external_id: "TEST_HIST_0022", body: "do ao vivo", metadata: {} });
    const r = await rodar();
    expect(r).toMatchObject({ gravadas: 28, existentes: 1 });
    expect(estado.mensagens.get("TEST_HIST_0022")).toEqual({
      id: "ao-vivo",
      external_id: "TEST_HIST_0022",
      body: "do ao vivo",
      metadata: {},
    });
  });
});

describe("rodadas que param e retomam", () => {
  beforeEach(() => {
    estado.lotes.push(lote("lote-a", fixture("history-messages-lote-a"), 30));
  });

  it("a rodada que cai no meio retoma da conversa seguinte e não conta de novo o que ela mesma gravou", async () => {
    // A 4ª gravação da importação falha: três conversas firmes, a 4ª gravada
    // nas mensagens mas não no cursor.
    estado.falharDepoisDe = 3;
    await expect(rodar()).rejects.toThrow("queda simulada");
    expect(estado.importacao.cursor).toMatchObject({ lote_id: "lote-a", indice_conversa: 3 });

    estado.falharDepoisDe = null;
    const r = await rodar();
    expect(r.status).toBe("concluida");
    // Nenhuma linha em dobro, e nada do que ela mesma gravou vira "existente".
    expect(estado.mensagens.size).toBe(29);
    expect(estado.importacao).toMatchObject({ conversas_feitas: 21, mensagens_existentes: 0, mensagens_ignoradas: 6 });
    // O limite, o mesmo da importação por QR (#999): o que a rodada que caiu
    // gravou e não firmou não é recontado na refeita (não dá para separar de uma
    // repetição entre lotes). A contagem fica ABAIXO, nunca acima.
    expect(estado.importacao.mensagens_gravadas).toBeLessThan(29);
  });

  it("sem tempo para outra conversa, para e guarda o cursor; a seguinte termina", async () => {
    let agora = AGORA;
    // Cada leitura do relógio anda 1 s; o prazo cabe poucas conversas.
    const relogio = () => (agora += 1_000);
    const primeira = await rodarRodadaDoPareamento(banco, IMP, { relogio, prazo: AGORA + 20_000 });
    expect(primeira.status).toBe("rodando");
    const parcial = estado.importacao.cursor?.indice_conversa ?? 0;
    expect(parcial).toBeGreaterThan(0);
    expect(parcial).toBeLessThan(21);

    const segunda = await rodar();
    expect(segunda.status).toBe("concluida");
    expect(estado.importacao).toMatchObject({ conversas_feitas: 21, mensagens_gravadas: 29, mensagens_ignoradas: 6 });
  });
});

describe("a falha deixa rastro e, repetida, para", () => {
  beforeEach(() => {
    estado.lotes.push(lote("lote-a", fixture("history-messages-lote-a"), 30));
  });

  it("um erro de banco guarda o motivo e conta a falha, sem parar a importação", async () => {
    const lerLote = banco.loteDaVez;
    banco.loteDaVez = async () => {
      throw new Error("lote_leitura: banco piscou");
    };
    const r = await rodar();
    expect(r.status).toBe("rodando");
    expect(estado.importacao).toMatchObject({
      status: "rodando",
      erro: "lote_leitura: banco piscou",
      cursor: { request_id: "id-de-teste-1", falhas_seguidas: 1 },
    });

    // A rodada seguinte que anda zera a contagem.
    banco.loteDaVez = lerLote;
    expect((await rodar()).status).toBe("concluida");
    expect(estado.importacao.cursor?.falhas_seguidas).toBeUndefined();
  });

  it(`na ${FALHAS_SEGUIDAS_QUE_PARAM}ª falha seguida, para em erro (o cron audita)`, async () => {
    banco.loteDaVez = async () => {
      throw new Error("lote_leitura: fora do ar");
    };
    const status: string[] = [];
    for (let i = 0; i < FALHAS_SEGUIDAS_QUE_PARAM; i++) status.push((await rodar()).status);
    expect(status).toEqual([...Array(FALHAS_SEGUIDAS_QUE_PARAM - 1).fill("rodando"), "erro"]);
    expect(estado.importacao).toMatchObject({ status: "erro", erro: "lote_leitura: fora do ar" });
  });
});

describe("o fim da entrega", () => {
  it("fila vazia com lote chegando há pouco: espera, sem concluir", async () => {
    estado.lotes.push({ ...lote("lote-a", fixture("history-messages-lote-a"), 1), error_message: LOTE_IMPORTADO });
    const r = await rodar();
    expect(r.status).toBe("rodando");
    expect(estado.importacao.status).toBe("rodando");
  });

  it(`fila vazia e nenhum lote há mais de ${SILENCIO_QUE_ENCERRA_MS / 60_000} minutos: conclui`, async () => {
    estado.lotes.push({ ...lote("lote-a", fixture("history-messages-lote-a"), 6), error_message: LOTE_IMPORTADO });
    expect((await rodar()).status).toBe("concluida");
  });

  it("lote sem corpo (o arquivo esvazia em 7 dias) fecha como perdido, sem gravar nada", async () => {
    estado.lotes.push(lote("lote-vazio", "", 30));
    const r = await rodar();
    expect(r).toEqual({ status: "concluida", gravadas: 0, existentes: 0 });
    expect(estado.lotes[0]?.error_message).toBe(LOTE_PERDIDO);
  });

  it("conexão removida durante a importação: cancela sem gravar", async () => {
    estado.lotes.push(lote("lote-a", fixture("history-messages-lote-a"), 30));
    estado.sessaoAtiva = false;
    const r = await rodar();
    expect(r.status).toBe("cancelada");
    expect(estado.importacao).toMatchObject({ status: "cancelada", erro: expect.stringContaining("removida") });
    expect(estado.mensagens.size).toBe(0);
    expect(estado.lotes[0]?.error_message).toBe(LOTE_NA_FILA);
  });
});

describe("quem pediu para ser apagado não volta", () => {
  beforeEach(() => {
    estado.lotes.push(lote("lote-a", fixture("history-messages-lote-a"), 30));
  });

  it("a conversa individual inteira fica de fora", async () => {
    estado.apagados.add(canonicalPhoneBR("+15555550006"));
    await rodar();
    for (const id of ["TEST_HIST_0006", "TEST_HIST_0016", "TEST_HIST_0022"]) expect(estado.mensagens.has(id)).toBe(false);
    expect(estado.conversas.has("15555550006@s.whatsapp.net")).toBe(false);
    expect(estado.importacao).toMatchObject({ mensagens_gravadas: 26, mensagens_ignoradas: 9 });
  });

  it("no grupo, só as mensagens dessa pessoa; o grupo segue", async () => {
    // O remetente de duas mensagens do grupo 5 (a foto e o álbum), pelo identificador opaco.
    estado.apagados.add("9000000000013");
    await rodar();
    expect(estado.mensagens.has("TEST_HIST_0015")).toBe(false);
    expect(estado.mensagens.has("TEST_HIST_0028")).toBe(false);
    expect(estado.mensagens.has("TEST_HIST_0030")).toBe(true);
    expect(estado.importacao).toMatchObject({ mensagens_gravadas: 27, mensagens_ignoradas: 8 });
  });
});

describe("edição e data da conversa entre lotes", () => {
  const bruto = () => JSON.parse(fixture("history-messages-lote-b")) as { messages: Array<Record<string, unknown>> };

  it("a edição muda o texto da original importada, e nunca o da mensagem do ao vivo", async () => {
    const l = bruto();
    const original = l.messages[0] as Record<string, unknown>;
    l.messages = [
      { ...original, messageid: "TEST_ORIGINAL", id: "x:TEST_ORIGINAL", text: "antes" },
      { ...original, messageid: "TEST_EDICAO", id: "x:TEST_EDICAO", text: "depois", edited: "TEST_ORIGINAL", messageTimestamp: 1793472100000 },
      { ...original, messageid: "TEST_EDICAO_DO_VIVO", id: "x:TEST_EDICAO_DO_VIVO", text: "nao", edited: "TEST_DO_VIVO" },
    ];
    estado.mensagens.set("TEST_DO_VIVO", { id: "vivo", external_id: "TEST_DO_VIVO", body: "do ao vivo", metadata: {} });
    estado.lotes.push(lote("lote-x", JSON.stringify(l), 30));
    await rodar();
    expect(estado.mensagens.get("TEST_ORIGINAL")).toMatchObject({ body: "depois", edited_at: "2026-10-31T18:41:40.000Z" });
    expect(estado.mensagens.get("TEST_DO_VIVO")?.body).toBe("do ao vivo");
    expect(estado.mensagens.has("TEST_EDICAO")).toBe(false);
  });

  it("a conversa que a importação criou avança a data com o lote mais novo, e não recua com o mais velho", async () => {
    const novo = bruto();
    const velho = bruto();
    const base = novo.messages[0] as Record<string, unknown>;
    novo.messages = [{ ...base, messageid: "TEST_NOVA", messageTimestamp: Date.parse("2026-11-20T10:00:00.000Z") }];
    velho.messages = [{ ...base, messageid: "TEST_VELHA", messageTimestamp: Date.parse("2026-10-01T10:00:00.000Z") }];
    estado.lotes.push(lote("lote-1", JSON.stringify(velho), 30), lote("lote-2", JSON.stringify(novo), 29), lote("lote-3", JSON.stringify(velho), 28));
    await rodar();
    expect(estado.conversas.get(base.chatid as string)?.last_message_at).toBe("2026-11-20T10:00:00.000Z");
  });
});
