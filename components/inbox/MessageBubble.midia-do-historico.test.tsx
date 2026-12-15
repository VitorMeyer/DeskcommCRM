/**
 * A mídia do HISTÓRICO IMPORTADO que nunca virou arquivo aparece como aviso.
 *
 * Sem ele, a bolha mostrava só a legenda (ou nada): nenhuma pista de que ali
 * havia uma foto, um áudio ou um documento. O aviso é o comum da mídia sem
 * arquivo (#6156, `lib/inbox/midia-ausente.ts`); este arquivo prova o caso do
 * pareamento do canal hospedado (PRD 07: mídia velha demais para a instância
 * entregar, gravada com `media_status = 'indisponivel'` e sem ponteiro) e que o
 * aviso sai UMA vez — o canal tinha um aviso próprio, que saiu na sincronização
 * de 2026-12-15 para não desenhar dois na mesma bolha.
 *
 * Sem provider de idioma o `t()` degrada para a chave (pt-BR).
 */
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { MessageBubble } from "./MessageBubble";
import type { Message } from "@/lib/types/messaging";

const AVISO = "O arquivo não está no CRM. Veja no WhatsApp do celular.";
const FORA_DO_CRM = "Veja no WhatsApp do celular.";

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
  it("`indisponivel` mostra o aviso uma vez e mantém a legenda", () => {
    render(<MessageBubble message={msg()} />);
    expect(screen.getAllByText(AVISO)).toHaveLength(1);
    expect(screen.getByText("legenda da foto")).toBeInTheDocument();
  });

  it("`fora_do_escopo` diz onde o arquivo está", () => {
    render(<MessageBubble message={msg({ metadata: { historico_importado: "true", media_status: "fora_do_escopo" } })} />);
    expect(screen.getAllByText(FORA_DO_CRM)).toHaveLength(1);
  });

  it("sem legenda, o aviso é o que diz que ali havia um arquivo", () => {
    render(<MessageBubble message={msg({ body: null })} />);
    expect(screen.getAllByText(AVISO)).toHaveLength(1);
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
