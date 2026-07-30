import type { SqlClient } from "../../db/postgres.js";
import type { StoredMessage } from "../conversations.js";

interface ConversationRow {
  last_inbound_at: string | null;
  last_inbound_wamid: string | null;
}

interface MessageRow {
  direction: StoredMessage["direction"];
  text: string;
  ts: string;
}

interface CompletedMessageRow extends MessageRow {
  id: string;
}

const CONTEXT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const CONTEXT_MESSAGE_LIMIT = 20;
export const CONTEXT_CHARACTER_LIMIT = 12_000;

/** PostgreSQL equivalent of the conversation repository. */
export async function recordInbound(
  db: SqlClient,
  input: { waId: string; wamid: string; text: string; ts: number },
): Promise<void> {
  const now = Date.now();
  await db.query(
    `INSERT INTO conversations (wa_id, last_inbound_at, last_inbound_wamid, created_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (wa_id) DO UPDATE SET
       last_inbound_at = EXCLUDED.last_inbound_at,
       last_inbound_wamid = EXCLUDED.last_inbound_wamid`,
    [input.waId, input.ts, input.wamid, now],
  );
  await db.query(
    `INSERT INTO messages (wa_id, wamid, direction, text, ts)
     VALUES ($1, $2, 'in', $3, $4)
     ON CONFLICT (wamid) DO NOTHING`,
    [input.waId, input.wamid, input.text, input.ts],
  );
}

export async function recordOutbound(db: SqlClient, input: { waId: string; text: string }): Promise<void> {
  await db.query(
    "INSERT INTO messages (wa_id, wamid, direction, text, ts) VALUES ($1, NULL, 'out', $2, $3)",
    [input.waId, input.text, Date.now()],
  );
}

export async function getLastInboundAt(db: SqlClient, waId: string): Promise<number | undefined> {
  const row = (await db.query<ConversationRow>("SELECT last_inbound_at FROM conversations WHERE wa_id = $1", [waId])).rows[0];
  return row?.last_inbound_at === null || row?.last_inbound_at === undefined ? undefined : Number(row.last_inbound_at);
}

export async function getLastInboundWamid(db: SqlClient, waId: string): Promise<string | undefined> {
  const row = (await db.query<ConversationRow>("SELECT last_inbound_wamid FROM conversations WHERE wa_id = $1", [waId])).rows[0];
  return row?.last_inbound_wamid ?? undefined;
}

export async function getRecentMessages(db: SqlClient, waId: string, limit: number): Promise<StoredMessage[]> {
  const rows = (await db.query<MessageRow>(
    "SELECT direction, text, ts FROM messages WHERE wa_id = $1 ORDER BY id DESC LIMIT $2",
    [waId, limit],
  )).rows;
  return rows.reverse().map((row) => ({ direction: row.direction, text: row.text, ts: Number(row.ts) }));
}

/** Clear model-visible history for one customer without deleting channel metadata or tickets. */
export async function clearConversationHistory(db: SqlClient, waId: string): Promise<number> {
  const result = await db.query("DELETE FROM messages WHERE wa_id = $1", [waId]);
  return result.rowCount ?? 0;
}

/**
 * Return bounded conversation history ending at the last successful outbound.
 * The current debounce batch is recorded before prompt(), so stopping here
 * prevents its inbound messages from being injected twice into a new session.
 */
export async function getCompletedConversationHistory(db: SqlClient, waId: string): Promise<StoredMessage[]> {
  const boundary = (await db.query<{ id: string; ts: string }>(
    "SELECT id, ts FROM messages WHERE wa_id = $1 AND direction = 'out' ORDER BY id DESC LIMIT 1",
    [waId],
  )).rows[0];
  if (!boundary) return [];

  const rows = (await db.query<CompletedMessageRow>(
    `SELECT id, direction, text, ts FROM messages
     WHERE wa_id = $1 AND id <= $2 AND ts >= $3
     ORDER BY id DESC LIMIT $4`,
    [waId, boundary.id, Number(boundary.ts) - CONTEXT_WINDOW_MS, CONTEXT_MESSAGE_LIMIT],
  )).rows;

  let characters = 0;
  const selected: StoredMessage[] = [];
  for (const row of rows) {
    const length = Array.from(row.text).length;
    if (characters + length > CONTEXT_CHARACTER_LIMIT) break;
    characters += length;
    selected.push({ direction: row.direction, text: row.text, ts: Number(row.ts) });
  }
  selected.reverse();

  // Do not begin a restored session with an orphaned previous reply.
  while (selected[0]?.direction === "out") selected.shift();
  return selected;
}
