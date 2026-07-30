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
/** Default number of prose messages replayed into a rebuilt session. */
export const CONTEXT_MESSAGE_LIMIT = 20;
export const CONTEXT_CHARACTER_LIMIT = 12_000;

/** Operator-settable bounds for the replay window. */
export const CONTEXT_MESSAGE_LIMIT_MIN = 4;
export const CONTEXT_MESSAGE_LIMIT_MAX = 100;

/**
 * How much live conversation is allowed on top of a replayed window before the
 * session is recycled. Must stay well above 1: a rebuilt session already starts
 * with a full replay window, so a multiplier at or near 1 makes every turn
 * re-trigger its own rebuild, discarding that turn's tool results and leaving
 * the model with nothing but its own prose — the conversation then drifts.
 */
const SESSION_REBUILD_MULTIPLIER = 3;

/**
 * Floor on headroom, expressed in turns rather than messages, so the guarantee
 * survives a change to the multiplier above. One turn is one customer message
 * plus one reply, so K turns of headroom needs 2K messages. A threshold merely
 * "greater than" the replay window is not enough: replay + 2 still rebuilds on
 * every single turn.
 */
const SESSION_REBUILD_MIN_HEADROOM_TURNS = 5;

export function clampContextMessageLimit(value: number): number {
  if (!Number.isFinite(value)) return CONTEXT_MESSAGE_LIMIT;
  return Math.min(CONTEXT_MESSAGE_LIMIT_MAX, Math.max(CONTEXT_MESSAGE_LIMIT_MIN, Math.floor(value)));
}

/**
 * Rebuild threshold derived from the replay window, never configured beside it.
 * Deriving is the point: two independently settable values could be made equal,
 * which is exactly the self-triggering rebuild loop this guards against.
 */
export function sessionRebuildMessageLimit(replayLimit: number): number {
  const replay = clampContextMessageLimit(replayLimit);
  return Math.max(replay + 2 * SESSION_REBUILD_MIN_HEADROOM_TURNS, replay * SESSION_REBUILD_MULTIPLIER);
}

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
export async function getCompletedConversationHistory(
  db: SqlClient,
  waId: string,
  messageLimit: number = CONTEXT_MESSAGE_LIMIT,
): Promise<StoredMessage[]> {
  const boundary = (await db.query<{ id: string; ts: string }>(
    "SELECT id, ts FROM messages WHERE wa_id = $1 AND direction = 'out' ORDER BY id DESC LIMIT 1",
    [waId],
  )).rows[0];
  if (!boundary) return [];

  const rows = (await db.query<CompletedMessageRow>(
    `SELECT id, direction, text, ts FROM messages
     WHERE wa_id = $1 AND id <= $2 AND ts >= $3
     ORDER BY id DESC LIMIT $4`,
    [waId, boundary.id, Number(boundary.ts) - CONTEXT_WINDOW_MS, clampContextMessageLimit(messageLimit)],
  )).rows;

  let characters = 0;
  const selected: StoredMessage[] = [];
  for (const row of rows) {
    const length = Array.from(row.text).length;
    // Rows are newest-first, so stopping here keeps the most recent contiguous
    // run. Always keep the newest message: one oversized reply must not wipe
    // the whole restored history and leave the model with no context at all.
    if (selected.length > 0 && characters + length > CONTEXT_CHARACTER_LIMIT) break;
    characters += length;
    selected.push({ direction: row.direction, text: row.text, ts: Number(row.ts) });
  }
  selected.reverse();

  // Do not begin a restored session with an orphaned previous reply.
  while (selected[0]?.direction === "out") selected.shift();
  return selected;
}
