/**
 * Recorte 4 do #636 — os dois desfechos em que o próprio turno decide o destino do job.
 *
 * O veto permanente CANCELA; o teto do dia DEVOLVE à fila. Nos dois o job já saiu de
 * `running` quando a função termina, e por isso as duas sempre lançam
 * `JobSettledError`: é ele que diz ao worker para não concluir nem re-tentar.
 *
 * Quem decide SE o desfecho aconteceu é o turno, que tem os envios e o veto na mão;
 * aqui mora só o que fazer. As duas rodam depois de `gravarEfeitosDoFimDoTurno`: o
 * checkpoint fica registrado mesmo quando nada saiu.
 */
import type pg from 'pg';

import type { DependenciasDoPonto } from '@/lib/ai/decisao/ponto';
import { perguntarUrgenciaAoJev, registrarUrgenciaDoJev } from '@/lib/ai/decisao/urgencia';

import type { ChannelSendResult } from '../../channel-adapter';
import { insertInboxItem } from '../../db/repository';
// applySendOutcome é disposição de FILA (cancel/reschedule + cache de opt-out), não
// egress de canal — o envio em si vai pelo adapter (ChannelAdapter). Ver F2-25.
import { applySendOutcome, type SendOutcome } from '../../edge/crm/send-message';
import { detectUrgencySignal } from '../../guardrails/sinal-de-urgencia';
import type { Logger } from '../../obs/logger';
import { carimboExigido, claimOfJob } from '../../queue/claim';
import { rescheduleJob, type JobRow } from '../../queue/queue';
import { JobSettledError } from '../job-settled-error';

export async function cancelarJobPorVetoPermanente(
  pool: pg.Pool,
  entrada: {
    blocked: Extract<ChannelSendResult, { kind: 'blocked' }>;
    tenantId: string;
    leadId: string;
    job: JobRow;
    workerId: string;
    queuedRetryDelayMs: number;
  },
): Promise<never> {
  const { blocked, tenantId, leadId, job, workerId, queuedRetryDelayMs } = entrada;
  // veto permanente (regra dura nº 2): cancela o job e cacheia o opt-out —
  // depois do checkpoint (o artefato do turno fica registrado mesmo em veto).
  await applySendOutcome(
    pool,
    blocked,
    {
      jobId: job.id,
      workerId,
      tenantId,
      leadId,
      jobClaim: claimOfJob(job),
    },
    { queuedRetryDelayMs },
  );
  throw new JobSettledError(
    'turno encerrado com veto do sink (is_blocked) — job cancelado em definitivo, checkpoint gravado',
  );
}

/**
 * A mensagem do turno ficou na FILA DO CANAL: um 429 com prazo, ou um 463 que só
 * volta por ação humana (`retryable: false`). Decide, sem efeito nenhum, o desfecho
 * que o job recebe — `null` quando nenhum envio do turno ficou na fila.
 *
 * Um envio que pode esperar reagenda o job pelo MAIOR prazo pedido (nunca abaixo do
 * knob `queuedRetryDelayMs`); basta um que exija a pessoa para o job encerrar sem
 * reenvio automático — reagendar repetiria um envio que o canal já disse que não sai
 * sozinho. A mensagem citada é a PRIMEIRA da fila: é ela que o ledger acompanha.
 *
 * Só o turno de ATENDIMENTO chama: no de follow-up o desfecho é do motor do fluxo,
 * que lê o ledger (`followup_message_not_sent`), e reagendar daqui tiraria a lease
 * dele no meio do passo (`tests/invariants/followup-turn-bridge.test.ts`).
 */
export function filaDoCanalNoTurno(
  outcomes: readonly ChannelSendResult[],
  queuedRetryDelayMs: number,
): Extract<SendOutcome, { kind: 'queued' }> | null {
  const naFila = outcomes.filter(
    (o): o is Extract<ChannelSendResult, { kind: 'queued' }> => o.kind === 'queued',
  );
  const primeiro = naFila[0];
  if (primeiro === undefined) return null;
  const todosPodemEsperar = naFila.every((o) => o.retryable !== false);
  return {
    kind: 'queued',
    idempotencyKey: primeiro.idempotencyKey,
    crmMessageId: primeiro.messageId,
    ...(todosPodemEsperar
      ? { retryAfterMs: Math.max(queuedRetryDelayMs, ...naFila.map((o) => o.retryAfterMs ?? 0)) }
      : { retryable: false }),
  };
}

/** Aplica o desfecho de `filaDoCanalNoTurno` ao job e lança `JobSettledError`. */
export async function devolverJobPelaFilaDoCanal(
  pool: pg.Pool,
  entrada: {
    fila: Extract<SendOutcome, { kind: 'queued' }>;
    tenantId: string;
    leadId: string;
    job: JobRow;
    workerId: string;
    queuedRetryDelayMs: number;
  },
): Promise<never> {
  const { fila, tenantId, leadId, job, workerId, queuedRetryDelayMs } = entrada;
  await applySendOutcome(
    pool,
    fila,
    {
      jobId: job.id,
      workerId,
      tenantId,
      leadId,
      jobClaim: claimOfJob(job),
    },
    { queuedRetryDelayMs },
  );
  throw new JobSettledError(
    fila.retryable === false
      ? 'mensagem queued exige ação humana — job encerrado sem reenvio automático'
      : 'mensagem queued — job reagendado sem consumir attempts',
  );
}

// Cap de warm-up/diário vetou toda tentativa de envio deste turno e nada saiu: sem
// isto, o job terminava 'ok' com `messages_sent: 0` e o lead ficava sem resposta até
// escrever de novo por conta própria (ou nunca) — medido em produção, 2026-08-29
// (número no dia 0 de warm-up, cap batido pelo volume da própria conversa de teste).
// Mesmo contrato da janela anti-ban (linha ~1233): adia sem gastar `attempts`, o job
// volta a 'pending' na hora certa e o mesmo turno roda de novo, com o mesmo contexto.
export async function devolverJobPeloTetoDoDia(
  pool: pg.Pool,
  entrada: {
    veto: { code: string; nextAllowedAt: Date };
    /** Todo inbound ainda sem resposta: numa rajada, o risco pode não estar na última. */
    inboundsPendentes: readonly string[];
    tenantId: string;
    leadId: string;
    conversationId: string;
    inboundMessageId: string | undefined;
    job: JobRow;
    workerId: string;
    /** O relógio do turno, não o da máquina: é nele que o veto calculou a abertura. */
    agora: Date;
    jev: DependenciasDoPonto | undefined;
    runLog: Logger;
  },
): Promise<never> {
  const {
    veto,
    inboundsPendentes,
    tenantId,
    leadId,
    conversationId,
    inboundMessageId,
    job,
    workerId,
    agora,
    jev,
    runLog,
  } = entrada;
  await rescheduleJob(pool, job.id, workerId, {
    acquiredAt: carimboExigido(claimOfJob(job)),
    delayMs: Math.max(veto.nextAllowedAt.getTime() - agora.getTime(), 1_000),
    reason: `cap de envio (${veto.code}) atingido — turno adiado para a próxima abertura`,
  });
  runLog.info('turno adiado — cap de envio atingido antes de qualquer mensagem sair', {
    code: veto.code,
    proxima_abertura: veto.nextAllowedAt.toISOString(),
  });
  // O reagendamento acima trata toda mensagem represada igual — um lead relatando
  // risco de segurança (freio, fumaça, bateria esquentando) esperaria a mesma janela
  // que um "bom dia" qualquer, às vezes horas (medido num tenant de produção:
  // 20h+ represado num relato de bateria superaquecendo). Sem furar o cap de
  // warm-up/diário em si (proteção anti-banimento — mexer nisso é decisão de
  // produto, não deste guardrail), abre um alerta CRÍTICO na Central agora, pra um
  // humano poder responder manualmente pelo próprio WhatsApp enquanto o número
  // aquece. Dedupe por (kind, ref) — não reabre um já aberto pra esta conversa.
  //
  // A REGRA continua decidindo (#2232): ela decide; onde não, o Jev só OPINA (R3),
  // nasce em observação e, com "Avisar a equipe", abre o MESMO alerta
  // `kind='handoff'`, sem a frase do cliente (#1747).
  if (inboundsPendentes.some((texto) => detectUrgencySignal(texto))) {
    await insertInboxItem(
      pool,
      tenantId,
      {
        kind: 'handoff',
        severity: 'critical',
        title: 'Lead com sinal de urgência represado pelo cap de envio do número',
        body:
          `Mensagem do lead parece relatar risco/urgência, mas o número está em ` +
          `warm-up/bateu o cap diário (${veto.code}) — a resposta automática só sai em ` +
          `${veto.nextAllowedAt.toISOString()}. Considere responder manualmente pelo ` +
          `WhatsApp enquanto o número aquece.`,
        refKind: 'conversation',
        refId: conversationId,
      },
      'kind_e_ref',
    ).catch((err) => {
      runLog.warn('alerta de urgência represada por warmup_cap falhou (best-effort)', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  } else {
    const mensagemRepresada = inboundsPendentes[inboundsPendentes.length - 1] ?? '';
    const urgencia = await perguntarUrgenciaAoJev(
      pool,
      {
        organizationId: tenantId,
        conversationId: conversationId || null,
        messageId: inboundMessageId ?? null,
        contactId: leadId || null,
        jobId: job.id,
        mensagem: mensagemRepresada,
      },
      jev,
    );
    if (urgencia !== null) {
      await registrarUrgenciaDoJev(pool, {
        organizationId: tenantId,
        contactId: leadId || null,
        conversationId: conversationId || null,
        messageId: inboundMessageId ?? null,
        jobId: job.id,
        urgencia,
      });
      if (urgencia.percebeu && urgencia.estado === 'decidindo') {
        await insertInboxItem(
          pool,
          tenantId,
          {
            kind: 'handoff',
            severity: 'critical',
            title: 'Lead com risco percebido pelo modelo de decisão represado pelo cap de envio',
            body:
              `A regra de urgência de hoje não reconheceu o risco, mas o modelo de decisão ` +
              `percebeu, numa mensagem represada, risco à segurança ou à saúde ` +
              `(origem: percebido pelo modelo de decisão, visível só para a equipe). O ` +
              `número está em warm-up/bateu o cap diário (${veto.code}) — a resposta ` +
              `automática só sai em ${veto.nextAllowedAt.toISOString()}. Considere ` +
              `responder manualmente pelo WhatsApp enquanto o número aquece.`,
            refKind: 'conversation',
            refId: conversationId,
          },
          'kind_e_ref',
        ).catch((err) => {
          runLog.warn('alerta de urgência percebida pelo modelo represada falhou (best-effort)', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }
  }
  throw new JobSettledError(
    'cap de envio atingido — job reagendado para a próxima abertura, sem mensagem enviada',
  );
}
