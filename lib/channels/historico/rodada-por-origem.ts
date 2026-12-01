/**
 * Qual rodada anda uma importação do histórico, pela ORIGEM dela.
 *
 * O cron `historico-import` anda toda importação `rodando`, e ele mora em
 * `app/`, onde nenhum nome de transporte entra (doutrina de restrição de canal).
 * A escolha fica aqui:
 *
 *   - `manual` e `queda` (#999, Spec 32): a rodada que LÊ o acervo do canal por
 *     QR, página a página (`./rodada.ts`);
 *   - `pareamento` (PRD 07): a rodada que grava o que o celular EMPURROU ao ler
 *     o QR do canal hospedado, lote a lote, do arquivo do webhook.
 *
 * O módulo do pareamento entra por import dinâmico: a rota do cron só o carrega
 * quando há uma importação dessas.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { rodarUmaRodada, type OpcoesDaRodada, type ResultadoDaRodada, type TetoDaRodada } from "./rodada";

/** A importação aberta pelo próprio lote do pareamento, sem ninguém pedir pela tela. */
export const ORIGEM_DO_PAREAMENTO = "pareamento";

export async function rodarRodadaDaImportacao(
  admin: SupabaseClient,
  importacao: { id: string; origem?: string | null },
  teto: TetoDaRodada,
  opcoes: OpcoesDaRodada = {},
): Promise<ResultadoDaRodada> {
  if (importacao.origem === ORIGEM_DO_PAREAMENTO) {
    const { rodarRodadaDoPareamentoNoBanco } = await import("../uazapi/importacao-do-pareamento");
    return rodarRodadaDoPareamentoNoBanco(admin, importacao.id, opcoes);
  }
  return rodarUmaRodada(admin, importacao.id, teto, opcoes);
}
