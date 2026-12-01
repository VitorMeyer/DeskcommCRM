/**
 * A mídia do HISTÓRICO IMPORTADO que nunca virou arquivo aparece como aviso.
 *
 * Sem ele, a bolha mostrava só a legenda (ou nada): nenhuma pista de que ali
 * havia uma foto, um áudio ou um documento. Vale para as duas importações —
 * a por QR (#999: `indisponivel` e `fora_do_escopo`) e a do pareamento do
 * canal hospedado (PRD 07: mídia velha demais para a instância entregar).
 *
 * Sem provider de idioma o `t()` degrada para a chave (pt-BR).
 */
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { MessageBubble } from "./MessageBubble";
import type { Message } from "@/lib/types/messaging";

const AVISO = "Mídia do histórico — arquivo não disponível";

function msg(over: Partial<Message> = {}): Message {
  return {
    id: "m1",
    organization_id: "org1",
    conversation_id: "c1",
    channel_session_id: "s1",
    contact_id: "ct1",
    external_id: "TEST_HIST_0015",
    type: "image",
    direction: "inbound",
    status: "delivered",
    ack: null,
    error_code: null,
    error_message: null,
    body: "legenda da foto",
    media_url: null,
    media_mime: "image/jpeg",
    media_size_bytes: null,
    media_storage_path: null,
    sent_via: "external_device",
    sent_by_user_id: null,
    sent_at: "2026-09-24T13:40:30.000Z",
    delivered_at: null,
    read_at: null,
    metadata: { historico_importado: "true", media_status: "indisponivel" },
    edited_at: null,
    revoked_at: null,
    reply_to_message_id: null,
    created_at: "2026-12-01T00:00:00.000Z",
    ...over,
  };
}

describe("MessageBubble — mídia do histórico sem arquivo", () => {
  it.each(["indisponivel", "fora_do_escopo"])("`%s` mostra o aviso e mantém a legenda", (status) => {
    render(<MessageBubble message={msg({ metadata: { historico_importado: "true", media_status: status } })} />);
    expect(screen.getByText(AVISO)).toBeInTheDocument();
    expect(screen.getByText("legenda da foto")).toBeInTheDocument();
  });

  it("sem legenda, o aviso é o que diz que ali havia um arquivo", () => {
    render(<MessageBubble message={msg({ body: null })} />);
    expect(screen.getByText(AVISO)).toBeInTheDocument();
  });

  it("mensagem do ao vivo sem arquivo (ainda baixando) não ganha o aviso do histórico", () => {
    render(<MessageBubble message={msg({ metadata: { media_status: "indisponivel" } })} />);
    expect(screen.queryByText(AVISO)).not.toBeInTheDocument();
  });

  it("a mídia do histórico que desceu é mostrada como mídia, sem aviso", () => {
    render(
      <MessageBubble
        message={msg({
          media_url: "referencia-do-canal:TEST_HIST_0026",
          media_storage_path: "org1/c1/m1.jpg",
          metadata: { historico_importado: "true", media_status: "stored" },
        })}
      />,
    );
    expect(screen.queryByText(AVISO)).not.toBeInTheDocument();
  });
});
