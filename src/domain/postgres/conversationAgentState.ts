import type { Database, SqlClient } from "../../db/database.js";
import {
  emptyConversationAgentState,
  normalizeConversationAgentState,
  reduceConversationAgentState,
  type ConversationAgentState,
  type SelectionEvidence,
} from "../conversationAgentState.js";

interface AgentStateRow {
  agent_state: unknown;
}

export async function getConversationAgentState(
  db: SqlClient,
  waId: string,
): Promise<ConversationAgentState> {
  const row = (await db.query<AgentStateRow>(
    "SELECT agent_state FROM conversations WHERE wa_id = $1",
    [waId],
  )).rows[0];
  return row ? normalizeConversationAgentState(row.agent_state) : emptyConversationAgentState();
}

/**
 * Apply all product evidence from one complete Pi agent run under a row lock.
 * The complete state is replaced atomically; JSON patch semantics are forbidden
 * because quantity and batch context must never leak across product changes.
 */
export async function applyConversationSelectionEvidence(
  db: Database,
  waId: string,
  evidence: readonly SelectionEvidence[],
): Promise<ConversationAgentState> {
  if (evidence.length === 0) return getConversationAgentState(db, waId);
  return db.withTransaction(async (transaction) => {
    const row = (await transaction.query<AgentStateRow>(
      "SELECT agent_state FROM conversations WHERE wa_id = $1 FOR UPDATE",
      [waId],
    )).rows[0];
    if (!row) return emptyConversationAgentState();

    const current = normalizeConversationAgentState(row.agent_state);
    const updatedAt = Date.now();
    const next = reduceConversationAgentState(current, evidence, updatedAt);
    if (JSON.stringify(next) === JSON.stringify(current)) return current;

    await transaction.query(
      `UPDATE conversations
       SET agent_state = $1::jsonb,
           agent_state_updated_at = $2
       WHERE wa_id = $3`,
      [JSON.stringify(next), updatedAt, waId],
    );
    return next;
  });
}

export async function clearConversationAgentState(
  db: SqlClient,
  waId: string,
): Promise<void> {
  await db.query(
    `UPDATE conversations
     SET agent_state = $1::jsonb,
         agent_state_updated_at = NULL
     WHERE wa_id = $2`,
    [JSON.stringify(emptyConversationAgentState()), waId],
  );
}
