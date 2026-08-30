import type { SqlClient } from "../../db/postgres.js";
import type { StoredMessage } from "../conversations.js";
import type { ChannelAddress, ChannelKind } from "../../channel/types.js";

interface ConversationRow {
  last_inbound_at: string | null;
  last_inbound_wamid: string | null;
}

interface ConversationAddressRow {
  channel: ChannelKind;
  account_id: string;
  external_user_id: string;
  display_phone: string | null;
}

interface MessageRow {
  direction: StoredMessage["direction"];
  text: string;
  ts: string;
}

interface PendingInboundRow {
  wa_id: string;
  text: string;
  idempotency_key: string;
  ts: string;
}

interface CompletedMessageRow extends MessageRow {
  id: string;
}

interface ToolMessageRow {
  id: string;
  text: string;
  ts: string;
  tool_call_id: string;
  tool_name: string;
  tool_arguments: unknown;
  tool_is_error: boolean | null;
}

const CONTEXT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Default number of prose messages replayed into a rebuilt session. */
export const CONTEXT_MESSAGE_LIMIT = 20;
export const CONTEXT_CHARACTER_LIMIT = 12_000;
/**
 * Replayed tool output is budgeted separately from prose. Retrieval results are
 * far larger than a customer message, and letting them share one budget would
 * let a single knowledge lookup push the conversation itself out of context.
 */
export const CONTEXT_TOOL_CHARACTER_LIMIT = 8_000;
export const CONTEXT_TOOL_RESULT_CHARACTER_LIMIT = 2_000;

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
  input: {
    waId: string;
    wamid: string;
    text: string;
    ts: number;
    idempotencyKey?: string;
    channel?: ChannelKind;
    accountId?: string;
    externalUserId?: string;
    displayPhone?: string;
  },
): Promise<boolean> {
  const now = Date.now();
  const channel = input.channel ?? "meta";
  const accountId = input.accountId ?? "legacy-meta";
  const externalUserId = input.externalUserId ?? input.waId;
  await db.query(
    `INSERT INTO conversations (
       wa_id, last_inbound_at, last_inbound_wamid, created_at,
       channel, account_id, external_user_id, display_phone
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (wa_id) DO UPDATE SET
       last_inbound_at = EXCLUDED.last_inbound_at,
       last_inbound_wamid = EXCLUDED.last_inbound_wamid,
       channel = EXCLUDED.channel,
       account_id = EXCLUDED.account_id,
       external_user_id = EXCLUDED.external_user_id,
       display_phone = COALESCE(EXCLUDED.display_phone, conversations.display_phone)`,
    [
      input.waId,
      input.ts,
      input.wamid,
      now,
      channel,
      accountId,
      externalUserId,
      input.displayPhone ?? null,
    ],
  );
  const inserted = await db.query(
    `INSERT INTO messages (
       wa_id, wamid, direction, text, ts, external_message_id, delivery_status
     )
     VALUES ($1, $2, 'in', $3, $4, $5, 'received')
     ON CONFLICT (wamid) DO NOTHING`,
    [input.waId, input.idempotencyKey ?? input.wamid, input.text, input.ts, input.wamid],
  );
  return (inserted.rowCount ?? 0) > 0;
}

export interface PendingInboundMessage {
  waId: string;
  text: string;
  idempotencyKey: string;
  timestamp: number;
}

/** Inbound rows remain recoverable until Dispatcher finishes their customer turn. */
export async function listPendingInboundMessages(db: SqlClient): Promise<PendingInboundMessage[]> {
  const rows = (await db.query<PendingInboundRow>(
    `SELECT m.wa_id, m.text, m.wamid AS idempotency_key, m.ts
     FROM messages m
     WHERE m.direction = 'in'
       AND m.delivery_status = 'received'
       AND m.wamid IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM outbound_jobs job
         WHERE job.status IN ('pending', 'sending', 'failed')
           AND m.wamid = ANY(job.inbound_wamids)
       )
     ORDER BY m.id ASC`,
  )).rows;
  return rows.map((row) => ({
    waId: row.wa_id,
    text: row.text,
    idempotencyKey: row.idempotency_key,
    timestamp: Number(row.ts),
  }));
}

export async function markInboundProcessed(
  db: SqlClient,
  idempotencyKeys: readonly string[],
): Promise<number> {
  if (idempotencyKeys.length === 0) return 0;
  const result = await db.query(
    `UPDATE messages
     SET delivery_status = 'processed', delivery_error = NULL
     WHERE direction = 'in'
       AND delivery_status = 'received'
       AND wamid = ANY($1::text[])`,
    [idempotencyKeys],
  );
  return result.rowCount ?? 0;
}

export async function markInboundExpired(
  db: SqlClient,
  idempotencyKeys: readonly string[],
  reason: string,
): Promise<number> {
  if (idempotencyKeys.length === 0) return 0;
  const result = await db.query(
    `UPDATE messages
     SET delivery_status = 'expired', delivery_error = $1
     WHERE direction = 'in'
       AND delivery_status = 'received'
       AND wamid = ANY($2::text[])`,
    [reason.slice(0, 1_000), [...idempotencyKeys]],
  );
  return result.rowCount ?? 0;
}

export async function recordOutbound(
  db: SqlClient,
  input: { waId: string; text: string; providerMessageId?: string },
): Promise<void> {
  await db.query(
    `INSERT INTO messages (
       wa_id, wamid, direction, text, ts, provider_message_id, delivery_status
     ) VALUES ($1, NULL, 'out', $2, $3, $4, 'sent')`,
    [input.waId, input.text, Date.now(), input.providerMessageId ?? null],
  );
}

export async function getConversationAddress(
  db: SqlClient,
  conversationKey: string,
): Promise<ChannelAddress | undefined> {
  const row = (await db.query<ConversationAddressRow>(
    `SELECT channel, account_id, external_user_id, display_phone
     FROM conversations WHERE wa_id = $1`,
    [conversationKey],
  )).rows[0];
  if (!row) return undefined;
  return {
    channel: row.channel,
    accountId: row.account_id,
    externalUserId: row.external_user_id,
    ...(row.display_phone ? { displayPhone: row.display_phone } : {}),
  };
}

/** One tool call and its result, kept in transcript order so a rebuild can replay the pair. */
export interface StoredToolCall {
  kind: "tool";
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  result: string;
  isError: boolean;
  ts: number;
}

export type RestoredEntry = (StoredMessage & { kind: "message" }) | StoredToolCall;

export async function recordToolCall(
  db: SqlClient,
  input: { waId: string; toolCallId: string; toolName: string; arguments: Record<string, unknown>; result: string; isError: boolean },
): Promise<void> {
  await db.query(
    `INSERT INTO messages (wa_id, wamid, direction, text, ts, tool_call_id, tool_name, tool_arguments, tool_is_error)
     VALUES ($1, NULL, 'tool', $2, $3, $4, $5, $6, $7)`,
    [
      input.waId,
      input.result,
      Date.now(),
      input.toolCallId,
      input.toolName,
      JSON.stringify(input.arguments ?? {}),
      input.isError,
    ],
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
  // A reset must also cancel generated-but-unsent replies; otherwise the
  // scheduler could deliver old conversation state after the operator reset.
  await db.query("DELETE FROM outbound_jobs WHERE wa_id = $1", [waId]);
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
): Promise<RestoredEntry[]> {
  const boundary = (await db.query<{ id: string; ts: string }>(
    "SELECT id, ts FROM messages WHERE wa_id = $1 AND direction = 'out' ORDER BY id DESC LIMIT 1",
    [waId],
  )).rows[0];
  if (!boundary) return [];

  // The window is counted in prose only, so recording tool calls never shrinks
  // how far back the customer is remembered.
  const rows = (await db.query<CompletedMessageRow>(
    `SELECT id, direction, text, ts FROM messages
     WHERE wa_id = $1 AND id <= $2 AND ts >= $3 AND direction IN ('in','out')
     ORDER BY id DESC LIMIT $4`,
    [waId, boundary.id, Number(boundary.ts) - CONTEXT_WINDOW_MS, clampContextMessageLimit(messageLimit)],
  )).rows;

  let characters = 0;
  const prose: Array<{ id: number; entry: RestoredEntry }> = [];
  for (const row of rows) {
    const length = Array.from(row.text).length;
    // Rows are newest-first, so stopping here keeps the most recent contiguous
    // run. Always keep the newest message: one oversized reply must not wipe
    // the whole restored history and leave the model with no context at all.
    if (prose.length > 0 && characters + length > CONTEXT_CHARACTER_LIMIT) break;
    characters += length;
    prose.push({
      id: Number(row.id),
      entry: { kind: "message", direction: row.direction, text: row.text, ts: Number(row.ts) },
    });
  }
  if (prose.length === 0) return [];
  prose.reverse();

  const merged = [...prose, ...await loadToolCalls(db, waId, prose[0]!.id, Number(boundary.id))]
    .sort((left, right) => left.id - right.id)
    .map((row) => row.entry);

  // A restored transcript must open on a customer message: a leading reply is
  // orphaned, and a leading tool result has no call to pair with.
  while (merged.length > 0 && !(merged[0]!.kind === "message" && merged[0]!.direction === "in")) merged.shift();
  return merged;
}

/** Tool calls interleaved with the kept prose, newest first until the budget runs out. */
async function loadToolCalls(
  db: SqlClient,
  waId: string,
  fromId: number,
  toId: number,
): Promise<Array<{ id: number; entry: RestoredEntry }>> {
  const rows = (await db.query<ToolMessageRow>(
    `SELECT id, text, ts, tool_call_id, tool_name, tool_arguments, tool_is_error FROM messages
     WHERE wa_id = $1 AND direction = 'tool' AND id >= $2 AND id <= $3
       AND tool_call_id IS NOT NULL AND tool_name IS NOT NULL
     ORDER BY id DESC`,
    [waId, fromId, toId],
  )).rows;

  let characters = 0;
  const selected: Array<{ id: number; entry: RestoredEntry }> = [];
  for (const row of rows) {
    // Truncate before budgeting: one large retrieval must cost its share, not
    // evict every other tool result behind it.
    const result = truncate(row.text, CONTEXT_TOOL_RESULT_CHARACTER_LIMIT);
    const length = Array.from(result).length;
    if (characters + length > CONTEXT_TOOL_CHARACTER_LIMIT) break;
    characters += length;
    selected.push({
      id: Number(row.id),
      entry: {
        kind: "tool",
        toolCallId: row.tool_call_id,
        toolName: row.tool_name,
        arguments: (row.tool_arguments ?? {}) as Record<string, unknown>,
        result,
        isError: row.tool_is_error ?? false,
        ts: Number(row.ts),
      },
    });
  }
  return selected;
}

function truncate(text: string, limit: number): string {
  const characters = Array.from(text);
  if (characters.length <= limit) return text;
  return `${characters.slice(0, limit).join("")}\n[truncated]`;
}
