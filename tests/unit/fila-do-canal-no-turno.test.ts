/**
 * O desfecho do job quando a resposta do agente fica na FILA do canal — o 429
 * com prazo e o 463 que espera a pessoa (canal hospedado, PRD 07).
 *
 * A decisão saiu do corpo do turno para `fim/desfecho-do-job.ts`, ao lado do
 * veto permanente e do teto do dia, e até aqui não tinha teste nenhum.
 */
import { describe, expect, it } from "vitest";

import { filaDoCanalNoTurno } from "@/lib/agent-engine/agent/fim/desfecho-do-job";
import type { ChannelSendResult } from "@/lib/agent-engine/channel-adapter";

const KNOB = 60_000;
const naFila = (over: Partial<Extract<ChannelSendResult, { kind: "queued" }>> = {}): ChannelSendResult => ({
  kind: "queued",
  idempotencyKey: "chave-1",
  messageId: "msg-1",
  ...over,
});

describe("filaDoCanalNoTurno", () => {
  it("nenhum envio na fila: nada a decidir", () => {
    expect(filaDoCanalNoTurno([], KNOB)).toBeNull();
    expect(
      filaDoCanalNoTurno([{ kind: "sent", idempotencyKey: "k", messageId: "m" } as ChannelSendResult], KNOB),
    ).toBeNull();
  });

  it("o 429 com prazo reagenda pelo prazo pedido, nunca abaixo do knob", () => {
    expect(filaDoCanalNoTurno([naFila({ retryAfterMs: 120_000 })], KNOB)).toEqual({
      kind: "queued",
      idempotencyKey: "chave-1",
      crmMessageId: "msg-1",
      retryAfterMs: 120_000,
    });
    expect(filaDoCanalNoTurno([naFila({ retryAfterMs: 5_000 })], KNOB)).toMatchObject({ retryAfterMs: KNOB });
    expect(filaDoCanalNoTurno([naFila()], KNOB)).toMatchObject({ retryAfterMs: KNOB });
  });

  it("vários na fila: o MAIOR prazo, e a primeira mensagem é a acompanhada", () => {
    const r = filaDoCanalNoTurno(
      [
        naFila({ retryAfterMs: 90_000 }),
        naFila({ idempotencyKey: "chave-2", messageId: "msg-2", retryAfterMs: 300_000 }),
      ],
      KNOB,
    );
    expect(r).toEqual({ kind: "queued", idempotencyKey: "chave-1", crmMessageId: "msg-1", retryAfterMs: 300_000 });
  });

  it("basta um 463 (só volta pela pessoa) para o job encerrar sem prazo", () => {
    const r = filaDoCanalNoTurno([naFila({ retryAfterMs: 90_000 }), naFila({ retryable: false })], KNOB);
    expect(r).toEqual({ kind: "queued", idempotencyKey: "chave-1", crmMessageId: "msg-1", retryable: false });
    expect(r).not.toHaveProperty("retryAfterMs");
  });
});
