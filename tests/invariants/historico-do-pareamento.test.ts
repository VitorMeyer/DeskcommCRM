import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { sql } from "./gov-helpers";

/**
 * 9614 · o histórico do pareamento do canal hospedado (PRD 07), cobrado no banco
 * que o CLONE recebe (`baseline.sql`):
 *
 *  - `importacoes_de_historico.origem` aceita `'pareamento'` SEM perder `'manual'`
 *    nem `'queda'` (um drop+add com a lista curta apagaria a 9033 do vocabulário);
 *  - a fila no arquivo de webhooks tem o índice parcial que a rodada usa;
 *  - a conversa de GRUPO que a importação cria (`closed`, sem dono) não entra no
 *    rodízio — a individual já tem esta prova na 0760, pela
 *    `fn_upsert_wa_conversation_importada`; a de grupo é um insert próprio.
 */
const org = randomUUID();
const sess = randomUUID();
const contato = randomUUID();

beforeAll(() => {
  sql(`insert into organizations (id, slug, legal_name, display_name) values ('${org}', '${org}', 'Par', 'Par');
    insert into channel_sessions (id, organization_id, waha_session_name, webhook_secret_encrypted) values ('${sess}', '${org}', '${sess}', '\\x00');
    insert into contacts (id, organization_id, name, display_name, kind, source, source_metadata)
      values ('${contato}', '${org}', 'Grupo', 'Grupo', 'whatsapp_group', 'whatsapp_group', '{"group_chat_id":"120363000000000001@g.us"}');`);
});

describe("9614 · a origem do pareamento", () => {
  it("as três origens são aceitas, cada uma com a janela que lhe cabe", () => {
    expect(
      sql(`begin;
        insert into importacoes_de_historico (organization_id, channel_session_id, status, dias, escopo, origem)
          values ('${org}', '${sess}', 'concluida', 90, 'todos', 'pareamento'),
                 ('${org}', '${sess}', 'concluida', 30, 'todos', 'manual');
        insert into importacoes_de_historico (organization_id, channel_session_id, status, dias, desde, ate, origem)
          values ('${org}', '${sess}', 'concluida', null, now() - interval '1 hour', now(), 'queda');
        select count(*) from importacoes_de_historico where channel_session_id = '${sess}';
        rollback;`).split("\n"),
    ).toContain("3");
  });

  it("origem fora do combinado é recusada", () => {
    expect(() =>
      sql(`insert into importacoes_de_historico (organization_id, channel_session_id, status, dias, origem)
        values ('${org}', '${sess}', 'rodando', 90, 'webhook');`),
    ).toThrow(/importacoes_de_historico_origem_check/);
  });

  it("a importação do pareamento divide a regra de uma rodando por número", () => {
    expect(() =>
      sql(`begin;
        insert into importacoes_de_historico (organization_id, channel_session_id, status, dias, origem)
          values ('${org}', '${sess}', 'rodando', 90, 'pareamento'), ('${org}', '${sess}', 'rodando', 90, 'pareamento');
        rollback;`),
    ).toThrow(/importacoes_de_historico_uma_rodando_idx/);
  });
});

describe("9614 · a fila no arquivo de webhooks", () => {
  it("o índice parcial existe e cobre só o lote na fila", () => {
    const def = sql(`select pg_get_indexdef('public.webhook_events_log_historico_na_fila_idx'::regclass);`);
    expect(def).toContain("(organization_id, channel_session_id, received_at)");
    expect(def).toContain("WHERE (error_message = 'historico_na_fila'::text)");
  });
});

describe("a conversa de grupo que a importação cria", () => {
  it("nasce fechada e sem dono, e não pede rodízio", () => {
    const conversa = randomUUID();
    expect(
      sql(`begin;
        insert into conversations (id, organization_id, contact_id, channel_session_id, channel, status, is_group, group_chat_id, unread_count_for_assignee, last_message_at)
          values ('${conversa}', '${org}', '${contato}', '${sess}', 'whatsapp', 'closed', true, '120363000000000001@g.us', 0, '2026-09-24T13:40:30Z');
        select count(*) from event_log where entity_id = '${conversa}' and event_type = 'conversation.routing_requested';
        rollback;`).split("\n"),
    ).toContain("0");
  });
});
