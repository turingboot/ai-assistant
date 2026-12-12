import type { SqlClient } from "../../db/postgres.js";

export type AutomationState = "active" | "human_requested" | "opted_out";

interface AutomationStateRow {
  automation_state: AutomationState;
  automation_state_changed_at: string | null;
  automation_state_reason: string | null;
}

export interface ConversationAutomationState {
  state: AutomationState;
  changedAt: number | undefined;
  reason: string | undefined;
}

export async function getConversationAutomationState(
  db: SqlClient,
  waId: string,
): Promise<ConversationAutomationState> {
  const row = (await db.query<AutomationStateRow>(
    `SELECT automation_state, automation_state_changed_at, automation_state_reason
     FROM conversations WHERE wa_id = $1`,
    [waId],
  )).rows[0];
  return {
    state: row?.automation_state ?? "active",
    changedAt: row?.automation_state_changed_at == null
      ? undefined
      : Number(row.automation_state_changed_at),
    reason: row?.automation_state_reason ?? undefined,
  };
}

export async function setConversationAutomationState(
  db: SqlClient,
  waId: string,
  state: AutomationState,
  reason?: string,
): Promise<void> {
  // A late handoff (including a tool result) must never undo a customer's STOP.
  await db.query(
    `UPDATE conversations
     SET automation_state = $1,
         automation_state_changed_at = $2,
         automation_state_reason = $3
     WHERE wa_id = $4
       AND ($1 <> 'human_requested' OR automation_state <> 'opted_out')`,
    [state, Date.now(), reason ?? null, waId],
  );
}

