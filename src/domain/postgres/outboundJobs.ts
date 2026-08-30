import type { Database, SqlClient } from "../../db/database.js";

export type OutboundJobStatus = "pending" | "sending" | "failed" | "sent" | "expired";

interface OutboundJobRow {
  id: string;
  dedupe_key: string;
  wa_id: string;
  text: string;
  inbound_wamids: string[];
  bypass_automation_state: boolean;
  status: OutboundJobStatus;
  attempt_count: number;
  next_attempt_at: string;
  lease_until: string | null;
  provider_message_id: string | null;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
}

export interface OutboundJob {
  id: number;
  dedupeKey: string;
  waId: string;
  text: string;
  inboundWamids: string[];
  bypassAutomationState: boolean;
  status: OutboundJobStatus;
  attemptCount: number;
  nextAttemptAt: number;
  leaseUntil: number | undefined;
  providerMessageId: string | undefined;
  lastError: string | undefined;
  createdAt: number;
  sentAt: number | undefined;
}

function toOutboundJob(row: OutboundJobRow): OutboundJob {
  return {
    id: Number(row.id),
    dedupeKey: row.dedupe_key,
    waId: row.wa_id,
    text: row.text,
    inboundWamids: row.inbound_wamids,
    bypassAutomationState: row.bypass_automation_state,
    status: row.status,
    attemptCount: row.attempt_count,
    nextAttemptAt: Number(row.next_attempt_at),
    leaseUntil: row.lease_until == null ? undefined : Number(row.lease_until),
    providerMessageId: row.provider_message_id ?? undefined,
    lastError: row.last_error ?? undefined,
    createdAt: Number(row.created_at),
    sentAt: row.sent_at == null ? undefined : Number(row.sent_at),
  };
}

function dedupeKeyFor(waId: string, inboundWamids: readonly string[]): string {
  return `${waId}\u001f${[...inboundWamids].sort().join("\u001f")}`;
}

const JOB_COLUMNS = `id, dedupe_key, wa_id, text, inbound_wamids,
  bypass_automation_state, status, attempt_count, next_attempt_at,
  lease_until, provider_message_id, last_error, created_at, sent_at`;

export async function createOutboundJob(
  db: SqlClient,
  input: {
    waId: string;
    text: string;
    inboundWamids: readonly string[];
    bypassAutomationState?: boolean;
    firstRetryAt?: number;
  },
): Promise<OutboundJob> {
  if (input.inboundWamids.length === 0) {
    throw new Error("outbound job requires at least one inbound idempotency key");
  }
  const now = Date.now();
  const dedupeKey = dedupeKeyFor(input.waId, input.inboundWamids);
  const row = (await db.query<OutboundJobRow>(
    `INSERT INTO outbound_jobs (
       dedupe_key, wa_id, text, inbound_wamids, bypass_automation_state,
       status, attempt_count, next_attempt_at, created_at
     ) VALUES ($1, $2, $3, $4, $5, 'pending', 0, $6, $7)
     ON CONFLICT (dedupe_key) DO UPDATE SET dedupe_key = EXCLUDED.dedupe_key
     RETURNING ${JOB_COLUMNS}`,
    [
      dedupeKey,
      input.waId,
      input.text,
      [...input.inboundWamids],
      input.bypassAutomationState ?? false,
      input.firstRetryAt ?? now + 60_000,
      now,
    ],
  )).rows[0]!;
  return toOutboundJob(row);
}

export async function listDueOutboundJobs(
  db: SqlClient,
  now = Date.now(),
  limit = 50,
): Promise<OutboundJob[]> {
  const rows = (await db.query<OutboundJobRow>(
    `SELECT ${JOB_COLUMNS}
     FROM outbound_jobs
     WHERE (status IN ('pending', 'failed') AND next_attempt_at <= $1)
        OR (status = 'sending' AND lease_until <= $1)
     ORDER BY next_attempt_at, id
     LIMIT $2`,
    [now, limit],
  )).rows;
  return rows.map(toOutboundJob);
}

export async function claimOutboundJob(
  db: SqlClient,
  jobId: number,
  input: { now?: number; leaseMs?: number; ignoreSchedule?: boolean } = {},
): Promise<OutboundJob | undefined> {
  const now = input.now ?? Date.now();
  const leaseUntil = now + (input.leaseMs ?? 5 * 60_000);
  const row = (await db.query<OutboundJobRow>(
    `UPDATE outbound_jobs
     SET status = 'sending', lease_until = $1
     WHERE id = $2
       AND (
         (status IN ('pending', 'failed') AND ($3::boolean = true OR next_attempt_at <= $4))
         OR (status = 'sending' AND lease_until <= $4)
       )
     RETURNING ${JOB_COLUMNS}`,
    [leaseUntil, jobId, input.ignoreSchedule ?? false, now],
  )).rows[0];
  return row ? toOutboundJob(row) : undefined;
}

export async function countPendingOutboundJobs(
  db: SqlClient,
  input: { channel: string; accountId: string },
): Promise<number> {
  const row = (await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM outbound_jobs job
     JOIN conversations conversation ON conversation.wa_id = job.wa_id
     WHERE job.status IN ('pending', 'sending', 'failed')
       AND conversation.channel = $1
       AND conversation.account_id = $2`,
    [input.channel, input.accountId],
  )).rows[0];
  return Number(row?.count ?? 0);
}

export async function markOutboundJobFailed(
  db: SqlClient,
  jobId: number,
  input: { error: string; nextAttemptAt: number },
): Promise<void> {
  await db.query(
    `UPDATE outbound_jobs
     SET status = 'failed', attempt_count = attempt_count + 1,
         next_attempt_at = $1, lease_until = NULL, last_error = $2
     WHERE id = $3 AND status IN ('pending', 'sending', 'failed')`,
    [input.nextAttemptAt, input.error.slice(0, 1_000), jobId],
  );
}

export async function expireOutboundJob(
  db: Database,
  jobId: number,
  error: string,
): Promise<void> {
  await db.withTransaction(async (transaction) => {
    const row = (await transaction.query<{ inbound_wamids: string[] }>(
      `UPDATE outbound_jobs
       SET status = 'expired', lease_until = NULL, last_error = $1
       WHERE id = $2 AND status IN ('pending', 'sending', 'failed')
       RETURNING inbound_wamids`,
      [error.slice(0, 1_000), jobId],
    )).rows[0];
    if (!row) return;
    await transaction.query(
      `UPDATE messages SET delivery_status = 'expired', delivery_error = $1
       WHERE direction = 'in' AND delivery_status = 'received'
         AND wamid = ANY($2::text[])`,
      [error.slice(0, 1_000), row.inbound_wamids],
    );
  });
}

export async function completeOutboundJob(
  db: Database,
  jobId: number,
  providerMessageId?: string,
): Promise<boolean> {
  return db.withTransaction(async (transaction) => {
    const row = (await transaction.query<{
      wa_id: string;
      text: string;
      inbound_wamids: string[];
    }>(
      `UPDATE outbound_jobs
       SET status = 'sent', provider_message_id = $1, last_error = NULL,
           lease_until = NULL, sent_at = $2
       WHERE id = $3 AND status IN ('pending', 'sending', 'failed')
       RETURNING wa_id, text, inbound_wamids`,
      [providerMessageId ?? null, Date.now(), jobId],
    )).rows[0];
    if (!row) return false;
    await transaction.query(
      `INSERT INTO messages (
         wa_id, wamid, direction, text, ts, provider_message_id,
         delivery_status, outbound_job_id
       ) VALUES ($1, NULL, 'out', $2, $3, $4, 'sent', $5)`,
      [row.wa_id, row.text, Date.now(), providerMessageId ?? null, jobId],
    );
    await transaction.query(
      `UPDATE messages SET delivery_status = 'processed', delivery_error = NULL
       WHERE direction = 'in' AND delivery_status = 'received'
         AND wamid = ANY($1::text[])`,
      [row.inbound_wamids],
    );
    return true;
  });
}

export async function expirePendingJobsForConversation(
  db: SqlClient,
  waId: string,
  reason: string,
  options: { includeControlAcknowledgements?: boolean } = {},
): Promise<number> {
  const result = await db.query<{ expired_count: string }>(
    `WITH expired AS (
       UPDATE outbound_jobs
       SET status = 'expired', lease_until = NULL, last_error = $1
       WHERE wa_id = $2 AND status IN ('pending', 'sending', 'failed')
         AND ($3::boolean = true OR bypass_automation_state = false)
       RETURNING inbound_wamids
     ), updated_messages AS (
       UPDATE messages
       SET delivery_status = 'expired', delivery_error = $1
       WHERE direction = 'in' AND delivery_status = 'received'
         AND wamid IN (SELECT unnest(inbound_wamids) FROM expired)
     )
     SELECT COUNT(*)::text AS expired_count FROM expired`,
    [reason.slice(0, 1_000), waId, options.includeControlAcknowledgements ?? false],
  );
  return Number(result.rows[0]?.expired_count ?? 0);
}
