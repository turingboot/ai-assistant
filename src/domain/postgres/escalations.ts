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

/** Every explicit order creates its own follow-up record. */
export type EscalationOutcome = "created";

export async function recordEscalation(
  db: SqlClient,
  input: { waId: string; reason: string; snapshot?: string },
): Promise<EscalationOutcome> {
  await createEscalation(db, input);
  return "created";
}

export async function listEscalations(db: SqlClient, status?: Escalation["status"]): Promise<Escalation[]> {
  const result = await db.query<EscalationRow>(`SELECT id, wa_id, reason, snapshot, status, created_at, handled_at
    FROM escalations WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC`, [status ?? null]);
  return result.rows.map(toEscalation);
}

export async function markEscalationHandled(db: SqlClient, id: number): Promise<void> {
  await db.query("UPDATE escalations SET status = 'handled', handled_at = $1 WHERE id = $2", [Date.now(), id]);
}
