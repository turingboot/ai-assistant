import type { SqlClient } from "../../db/database.js";
import {
  AGENT_STATE_SCHEMA_VERSION,
  emptyConversationAgentState,
  normalizeConversationAgentState,
  type ConversationAgentState,
  type ConversationAgentStatePatch,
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

export async function mergeConversationAgentState(
  db: SqlClient,
  waId: string,
  patch: ConversationAgentStatePatch,
): Promise<void> {
  const updatedAt = Date.now();
  const update = {
    ...patch,
    schemaVersion: AGENT_STATE_SCHEMA_VERSION,
    updatedAt,
  };
  await db.query(
    `UPDATE conversations
     SET agent_state = COALESCE(agent_state, '{}'::jsonb) || $1::jsonb,
         agent_state_updated_at = $2
     WHERE wa_id = $3`,
    [JSON.stringify(update), updatedAt, waId],
  );
}
