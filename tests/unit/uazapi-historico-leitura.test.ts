/**
 * A leitura do lote do histórico do pareamento (PRD 07), sobre os lotes REAIS
 * sanitizados de 2026-11-30 (`tests/fixtures/uazapi/history-*.json`).
 *
 * O que está em jogo: cada item passa pelo leitor do ao vivo, e a única
 * diferença de forma medida — o `content` do histórico é JSON GUARDADO EM
 * TEXTO — tem de ser desfeita antes, senão legenda, tipo do arquivo e nome do
 * documento se perdem sem erro nenhum.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  abrirConteudo,
  conversasDoLote,
  DIAS_DA_MIDIA_QUE_AINDA_DESCE,
  lerLoteDoHistorico,
  midiaAindaDesce,
  type ItemDoHistorico,
} from "@/lib/channels/uazapi/historico";

const fixture = (nome: string) => readFileSync(join(__dirname, "../fixtures/uazapi", `${nome}.json`), "utf8");

function itensDo(nome: string): ItemDoHistorico[] {
  const r = lerLoteDoHistorico(fixture(nome));
  if (!r.ok) throw new Error(`a fixture ${nome} deveria ser um lote`);
  return r.itens;
}

const porId = (itens: ItemDoHistorico[], id: string) =>
  itens.find((i) =>
    i.tipo === "individual"
      ? i.evento.message.externalId === id
      : i.tipo === "grupo"
        ? i.evento.entrada.externalId === id
        : false,
  );

describe("lote de mensagens do histórico", () => {
  const itens = itensDo("history-messages-lote-a");

  it("lê os 36 itens: 16 de conversa individual, 13 de grupo, 1 edição e 6 sem fala", () => {
    const conta = (t: ItemDoHistorico["tipo"]) => itens.filter((i) => i.tipo === t).length;
    expect(itens).toHaveLength(36);
    expect({
      individual: conta("individual"),
      grupo: conta("grupo"),
      edicao: conta("edicao"),
      ignorado: conta("ignorado"),
    }).toEqual({ individual: 16, grupo: 13, edicao: 1, ignorado: 6 });
  });

  it("o external_id é o `messageid`, o mesmo que o webhook ao vivo grava", () => {
    const bruto = JSON.parse(fixture("history-messages-lote-a")) as { messages: Array<{ messageid: string }> };
    const ids = new Set(bruto.messages.map((m) => m.messageid));
    for (const i of itens) {
      if (i.tipo === "individual") expect(ids.has(i.evento.message.externalId)).toBe(true);
      if (i.tipo === "grupo") expect(ids.has(i.evento.entrada.externalId)).toBe(true);
    }
  });

  it("abre o `content` guardado em texto: o documento chega com o nome do arquivo e a foto com o tipo", () => {
    const documento = porId(itens, "TEST_HIST_0006");
    expect(documento).toMatchObject({
      tipo: "individual",
      evento: {
        message: {
          direction: "outbound",
          attachments: [{ type: "document", url: "uazapi-message:TEST_HIST_0006", filename: "arquivo-de-teste-13.docx" }],
        },
      },
    });
    expect(porId(itens, "TEST_HIST_0015")).toMatchObject({
      tipo: "grupo",
      evento: { entrada: { type: "image", mediaUrl: "uazapi-message:TEST_HIST_0015", mediaMime: "image/jpeg" } },
    });
  });

  it("o pino na grafia do WhatsApp (`degreesLatitude`) vira localização, no grupo e na conversa individual", () => {
    expect(porId(itens, "TEST_HIST_0039")).toMatchObject({
      tipo: "individual",
      evento: { message: { location: { latitude: -23.5505, longitude: -46.6333 } } },
    });
    expect(porId(itens, "TEST_HIST_0034")).toMatchObject({
      tipo: "grupo",
      evento: { entrada: { type: "location" } },
    });
  });

  it("o vídeo redondo (`PtvMessage`) é vídeo", () => {
    expect(porId(itens, "TEST_HIST_0008")).toMatchObject({
      tipo: "grupo",
      evento: { entrada: { type: "video", mediaUrl: "uazapi-message:TEST_HIST_0008", mediaMime: "video/mp4" } },
    });
  });

  it("o grupo leva o nome (`groupName`), que o evento ao vivo não traz", () => {
    expect(porId(itens, "TEST_HIST_0007")).toMatchObject({ tipo: "grupo", nome: "Nome de teste 1" });
  });

  it("a edição aponta a ORIGINAL e leva a hora da própria mensagem de edição", () => {
    const edicao = itens.find((i) => i.tipo === "edicao");
    expect(edicao).toEqual({
      tipo: "edicao",
      chatId: "120363000000000003@g.us",
      sentAt: "2026-09-21T13:28:12.000Z",
      evento: { kind: "edited", externalId: "TEST_HIST_0012", body: "texto de teste 22" },
    });
  });

  it("agrupa por conversa na ordem do lote, com a data da mais nova", () => {
    const conversas = conversasDoLote(itens);
    expect(conversas).toHaveLength(21);
    expect(conversas.find((c) => c.chatId === "15555550006@s.whatsapp.net")).toMatchObject({
      tipo: "individual",
      ultimaEm: "2026-11-17T15:06:40.000Z",
    });
    expect(conversas.find((c) => c.chatId === "15555550006@s.whatsapp.net")?.mensagens.map((m) => m.evento.kind)).toEqual([
      "message",
      "message",
      "message",
    ]);
    expect(conversas.find((c) => c.chatId === "120363000000000005@g.us")).toMatchObject({
      tipo: "grupo",
      ultimaEm: "2026-09-24T13:40:30.000Z",
    });
  });
});

describe("o que não é conversa com cliente", () => {
  it("status e canal de transmissão ficam de fora, com o motivo", () => {
    const lote = JSON.parse(fixture("history-messages-lote-b")) as { messages: Array<Record<string, unknown>> };
    const base = lote.messages[0];
    lote.messages = [
      { ...base, messageid: "TEST_STATUS", chatid: "status@broadcast" },
      { ...base, messageid: "TEST_CANAL", chatid: "120363000000000099@newsletter" },
    ];
    const r = lerLoteDoHistorico(JSON.stringify(lote));
    expect(r).toMatchObject({
      ok: true,
      itens: [
        { tipo: "ignorado", motivo: "status_ou_transmissao" },
        { tipo: "ignorado", motivo: "status_ou_transmissao" },
      ],
    });
  });

  it("o eco do próprio envio pela API não volta: ele já está no CRM", () => {
    const lote = JSON.parse(fixture("history-messages-lote-b")) as { messages: Array<Record<string, unknown>> };
    lote.messages = [{ ...lote.messages[0], fromMe: true, wasSentByApi: true }];
    expect(lerLoteDoHistorico(JSON.stringify(lote))).toMatchObject({
      ok: true,
      itens: [{ tipo: "ignorado", motivo: "eco_da_api" }],
    });
  });

  it.each(["history-chats", "history-calls", "history-labels", "history-status"])(
    "%s é lote de histórico sem mensagem a importar",
    (nome) => {
      const r = lerLoteDoHistorico(fixture(nome));
      expect(r).toMatchObject({ ok: true, requestId: "id-de-teste-1", itens: [] });
    },
  );

  it("corpo que não é lote de histórico é recusado", () => {
    expect(lerLoteDoHistorico(fixture("messages-inbound-text"))).toEqual({ ok: false, motivo: "nao_e_historico" });
    expect(lerLoteDoHistorico("{nao é json")).toEqual({ ok: false, motivo: "json_invalido" });
  });
});

describe("abrir o conteúdo", () => {
  it("só JSON de objeto vira objeto; texto que por acaso parseia continua texto", () => {
    expect(abrirConteudo({ content: '{"caption":"legenda"}' })).toEqual({ content: { caption: "legenda" } });
    expect(abrirConteudo({ content: "123" })).toEqual({ content: "123" });
    expect(abrirConteudo({ content: "olá" })).toEqual({ content: "olá" });
    expect(abrirConteudo({ content: "{quebrado" })).toEqual({ content: "{quebrado" });
    expect(abrirConteudo({ content: { ja: "objeto" } })).toEqual({ content: { ja: "objeto" } });
  });
});

describe("a janela da mídia", () => {
  const agora = new Date("2026-12-01T12:00:00.000Z");
  const diasAtras = (d: number) => new Date(agora.getTime() - d * 86_400_000).toISOString();

  it(`até ${DIAS_DA_MIDIA_QUE_AINDA_DESCE} dias a mídia ainda desce; depois, não`, () => {
    expect(midiaAindaDesce(diasAtras(0.5), agora)).toBe(true);
    expect(midiaAindaDesce(diasAtras(DIAS_DA_MIDIA_QUE_AINDA_DESCE), agora)).toBe(true);
    expect(midiaAindaDesce(diasAtras(DIAS_DA_MIDIA_QUE_AINDA_DESCE + 0.01), agora)).toBe(false);
    // Medido: 9 dias já é 404 na instância.
    expect(midiaAindaDesce(diasAtras(9), agora)).toBe(false);
  });

  it("sem data, não se aposta num 404", () => {
    expect(midiaAindaDesce(null, agora)).toBe(false);
    expect(midiaAindaDesce("não é data", agora)).toBe(false);
  });
});
