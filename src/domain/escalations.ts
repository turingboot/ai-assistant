/**
 * 转人工工单(SPEC FR1.4 / FR3.2)。
 * wa_id 永远由服务端写入,不接受任何来自对话内容的身份。
 */
import type { LegacySynchronousDatabase as Db } from "../db/database.js";

export interface Escalation {
  id: number;
  waId: string;
  reason: string;
  snapshot: string | null;
  status: "pending" | "handled";
  createdAt: number;
}

interface EscalationRow {
  id: number;
  wa_id: string;
  reason: string;
  snapshot: string | null;
  status: "pending" | "handled";
  created_at: number;
}

export function createEscalation(
  db: Db,
  input: { waId: string; reason: string; snapshot?: string | null },
): number {
  const info = db
    .prepare(
      `INSERT INTO escalations (wa_id, reason, snapshot, status, created_at)
       VALUES (?, ?, ?, 'pending', ?)`,
    )
    .run(input.waId, input.reason, input.snapshot ?? null, Date.now());
  return Number(info.lastInsertRowid);
}

export function listEscalations(db: Db, status?: "pending" | "handled"): Escalation[] {
  const rows = (
    status
      ? db
          .prepare(
            `SELECT id, wa_id, reason, snapshot, status, created_at FROM escalations
             WHERE status = ? ORDER BY created_at DESC`,
          )
          .all(status)
      : db
          .prepare(
            `SELECT id, wa_id, reason, snapshot, status, created_at FROM escalations
             ORDER BY created_at DESC`,
          )
          .all()
  ) as EscalationRow[];

  return rows.map((r) => ({
    id: r.id,
    waId: r.wa_id,
    reason: r.reason,
    snapshot: r.snapshot,
    status: r.status,
    createdAt: r.created_at,
  }));
}

export function markEscalationHandled(db: Db, id: number): void {
  db.prepare("UPDATE escalations SET status = 'handled', handled_at = ? WHERE id = ?").run(
    Date.now(),
    id,
  );
}
