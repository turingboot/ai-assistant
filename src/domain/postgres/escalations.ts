import type { Database, SqlClient } from "../../db/postgres.js";
import type { Escalation } from "../escalations.js";
import { setConversationAutomationState } from "./conversationState.js";
import { expirePendingJobsForConversation } from "./outboundJobs.js";

interface EscalationRow {
  id: string;
  wa_id: string;
  reason: string;
  snapshot: string | null;
  status: Escalation["status"];
  created_at: string;
  handled_at: string | null;
}

function toEscalation(row: EscalationRow): Escalation {
  return {
    id: Number(row.id),
    waId: row.wa_id,
    reason: row.reason,
    snapshot: row.snapshot,
    status: row.status,
    createdAt: Number(row.created_at),
  };
}

export async function createEscalation(db: SqlClient, input: { waId: string; reason: string; snapshot?: string }): Promise<void> {
  await db.query(`INSERT INTO escalations (wa_id, reason, snapshot, status, created_at)
    VALUES ($1, $2, $3, 'pending', $4)`, [input.waId, input.reason, input.snapshot ?? null, Date.now()]);
}

/** Every explicit order creates its own follow-up record. */
export type EscalationOutcome = "created";

// The inbound handler already owns a transaction. Admin and tool calls pass
// the database handle and need the ticket and automation changes to commit together.
function withEscalationTransaction(
  db: SqlClient & Partial<Pick<Database, "withTransaction">>,
  write: (client: SqlClient) => Promise<void>,
): Promise<void> {
  return db.withTransaction ? db.withTransaction(write) : write(db);
}

export async function recordEscalation(
  db: SqlClient,
  input: { waId: string; reason: string; snapshot?: string },
): Promise<EscalationOutcome> {
  await withEscalationTransaction(db, async (client) => {
    await createEscalation(client, input);
    await setConversationAutomationState(client, input.waId, "human_requested", input.reason);
    await expirePendingJobsForConversation(client, input.waId, "会话已转人工，取消此前尚未发送的自动回复");
  });
  return "created";
}

export async function listEscalations(db: SqlClient, status?: Escalation["status"]): Promise<Escalation[]> {
  const result = await db.query<EscalationRow>(`SELECT id, wa_id, reason, snapshot, status, created_at, handled_at
    FROM escalations WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC`, [status ?? null]);
  return result.rows.map(toEscalation);
}

export async function getEscalationById(db: SqlClient, id: number): Promise<Escalation | undefined> {
  const row = (await db.query<EscalationRow>(`SELECT id, wa_id, reason, snapshot, status, created_at, handled_at
    FROM escalations WHERE id = $1`, [id])).rows[0];
  return row ? toEscalation(row) : undefined;
}

export async function countEscalations(
  db: SqlClient,
  options: { query?: string; status?: "" | Escalation["status"] } = {},
): Promise<number> {
  const query = options.query?.trim() ?? "";
  const status = options.status ?? "";
  const row = (await db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM escalations
    WHERE ($1 = '' OR wa_id ILIKE $2 OR reason ILIKE $2 OR snapshot ILIKE $2)
      AND ($3 = '' OR status = $3)`, [query, `%${query}%`, status])).rows[0]!;
  return Number(row.count);
}

export async function listEscalationsPage(db: SqlClient, options: {
  query?: string;
  status?: "" | Escalation["status"];
  sort?: "createdAt" | "status";
  order?: "asc" | "desc";
  limit: number;
  offset: number;
}): Promise<Escalation[]> {
  const query = options.query?.trim() ?? "";
  const status = options.status ?? "";
  const sortColumn = options.sort === "status" ? "status" : "created_at";
  // A queue defaults to oldest first so the longest-waiting customer is visible.
  const order = options.order === "desc" ? "DESC" : "ASC";
  const rows = (await db.query<EscalationRow>(`SELECT id, wa_id, reason, snapshot, status, created_at, handled_at
    FROM escalations
    WHERE ($1 = '' OR wa_id ILIKE $2 OR reason ILIKE $2 OR snapshot ILIKE $2)
      AND ($3 = '' OR status = $3)
    ORDER BY ${sortColumn} ${order}, id ${order} LIMIT $4 OFFSET $5`,
  [query, `%${query}%`, status, options.limit, options.offset])).rows;
  return rows.map(toEscalation);
}

export async function setEscalationStatus(db: SqlClient, id: number, status: Escalation["status"]): Promise<void> {
  await withEscalationTransaction(db, async (client) => {
    const row = (await client.query<{ wa_id: string }>(
      `UPDATE escalations SET status = $1, handled_at = $2 WHERE id = $3 AND status <> $1
       RETURNING wa_id`,
      [status, status === "handled" ? Date.now() : null, id],
    )).rows[0];
    if (!row) return;
    if (status === "pending") {
      await setConversationAutomationState(client, row.wa_id, "human_requested", "人工工单重新打开");
      return;
    }

    // Concurrent closings of different tickets must see each other's commits.
    // Take the conversation lock before reading pending tickets in a fresh statement.
    await client.query("SELECT wa_id FROM conversations WHERE wa_id = $1 FOR UPDATE", [row.wa_id]);
    await client.query(
      `UPDATE conversations
       SET automation_state = 'active', automation_state_changed_at = $2, automation_state_reason = $3
       WHERE wa_id = $1 AND automation_state = 'human_requested'
         AND NOT EXISTS (SELECT 1 FROM escalations WHERE wa_id = $1 AND status = 'pending')`,
      [row.wa_id, Date.now(), "人工处理完成，恢复自动客服"],
    );
  });
}

export async function markEscalationHandled(db: SqlClient, id: number): Promise<void> {
  await setEscalationStatus(db, id, "handled");
}
