import type { SqlClient } from "../../db/postgres.js";
import type { Escalation } from "../escalations.js";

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

/**
 * 一个客户在一次跟进周期里只该有一张待办工单。
 *
 * 客户连着问「50mg 多少钱」「那 60mg 呢」「40mg 呢」时,每一问都会触发一次转人工;
 * 逐条建单会让同事收到一串内容雷同的工单,也让机器人每轮都重复说一遍「已经帮您提交了」。
 * 所以已有 pending 工单时把新原因并进去,信息不丢,单子不涨。
 * 只并 pending:同事已处理过(handled)之后再出的问题,是新的一件事。
 */
export type EscalationOutcome = "created" | "merged" | "duplicate";

export async function recordEscalation(
  db: SqlClient,
  input: { waId: string; reason: string; snapshot?: string },
): Promise<EscalationOutcome> {
  const open = (await db.query<{ id: string; reason: string }>(
    "SELECT id, reason FROM escalations WHERE wa_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
    [input.waId],
  )).rows[0];

  if (!open) {
    await createEscalation(db, input);
    return "created";
  }
  // 同一个原因重复报不再追加,否则模型多调一次工具工单就长一截
  if (open.reason.includes(input.reason.trim())) return "duplicate";
  await db.query("UPDATE escalations SET reason = $1 WHERE id = $2", [
    `${open.reason}\n· ${input.reason.trim()}`,
    open.id,
  ]);
  return "merged";
}

export async function listEscalations(db: SqlClient, status?: Escalation["status"]): Promise<Escalation[]> {
  const result = await db.query<EscalationRow>(`SELECT id, wa_id, reason, snapshot, status, created_at, handled_at
    FROM escalations WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC`, [status ?? null]);
  return result.rows.map(toEscalation);
}

export async function markEscalationHandled(db: SqlClient, id: number): Promise<void> {
  await db.query("UPDATE escalations SET status = 'handled', handled_at = $1 WHERE id = $2", [Date.now(), id]);
}
