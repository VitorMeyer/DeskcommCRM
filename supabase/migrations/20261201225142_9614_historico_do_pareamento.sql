-- manifest: importação do histórico do pareamento do canal hospedado — `importacoes_de_historico.origem` aceita `'pareamento'` (a importação que o próprio lote do QR abre, sem ninguém pedir pela tela) sem perder `'manual'` nem `'queda'`; índice parcial em `webhook_events_log` para a rodada achar o lote de mensagens que espera na fila (`error_message = 'historico_na_fila'`).
-- 9614 · Histórico do pareamento (PRD 07).
--
-- Ao ler o QR, o celular manda à instância até 90 dias de conversa, e ela os
-- repassa ao webhook em lotes (medido em 2026-11-30: 83 lotes em ~6 minutos,
-- 22.012 mensagens). A instância guarda só ~7 dias: o lote é a única cópia do
-- resto. O webhook arquiva o corpo cru de cada lote em `webhook_events_log`
-- antes de qualquer leitura, e o ARQUIVO é a fila: o lote de mensagens fecha a
-- linha com `historico_na_fila`, e a rodada do cron `historico-import` o grava
-- e troca para `historico_importado`.
--
-- O estado e os contadores ficam na tabela da importação por QR (#999, 0761):
-- é ela que o cron anda e que conta gravadas, existentes, ignoradas e mídias.
-- Só faltava a origem. Sem a lista inteira, um drop+add com o valor novo
-- apagaria 'manual' ou 'queda' (9033) do vocabulário — o mesmo cuidado da 9613.
--
-- O índice: sem ele, achar o lote da vez numa organização com milhões de
-- webhooks arquivados varreria o índice por organização inteiro, a cada minuto,
-- enquanto houver importação rodando. Parcial: só as linhas na fila (no máximo
-- dezenas, e só durante uma entrega) entram nele.

do $$
begin
  alter table public.importacoes_de_historico
    drop constraint if exists importacoes_de_historico_origem_check;
  alter table public.importacoes_de_historico
    add constraint importacoes_de_historico_origem_check
    check (origem in ('manual', 'queda', 'pareamento'));
end
$$;

comment on column public.importacoes_de_historico.origem is
  'manual = o administrador pediu pela tela; queda = aberta sozinha pela volta de uma queda do número (Spec 32); pareamento = aberta pelo próprio lote de histórico que o celular manda ao ler o QR do canal hospedado (PRD 07).';

create index if not exists webhook_events_log_historico_na_fila_idx
  on public.webhook_events_log (organization_id, channel_session_id, received_at)
  where error_message = 'historico_na_fila';
