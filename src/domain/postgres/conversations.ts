import type { SqlClient } from "../../db/postgres.js";
import type { StoredMessage } from "../conversations.js";
import type { ChannelAddress, ChannelKind } from "../../channel/types.js";
import { clearConversationAgentState } from "./conversationAgentState.js";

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

const CONTEXT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Default number of prose messages replayed into a rebuilt session. */
export const CONTEXT_MESSAGE_LIMIT = 20;
export const CONTEXT_CHARACTER_LIMIT = 12_000;

/** Operator-settable bounds for the replay window. */
export const CONTEXT_MESSAGE_LIMIT_MIN = 4;
export const CONTEXT_MESSAGE_LIMIT_MAX = 100;

export function clampContextMessageLimit(value: number): number {
  if (!Number.isFinite(value)) return CONTEXT_MESSAGE_LIMIT;
  return Math.min(CONTEXT_MESSAGE_LIMIT_MAX, Math.max(CONTEXT_MESSAGE_LIMIT_MIN, Math.floor(value)));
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
  // Only the transaction that inserted this message may advance the address
  // and service window. A replay of an older wamid must not rewind either.
  const inserted = await db.query(
    `WITH accepted AS (
       INSERT INTO messages (wa_id, wamid, direction, text, ts, external_message_id, delivery_status)
       VALUES ($1, $9, 'in', $10, $2, $3, 'received')
       ON CONFLICT (wamid) DO NOTHING
       RETURNING wa_id
     ), advanced AS (
       INSERT INTO conversations (
         wa_id, last_inbound_at, last_inbound_wamid, created_at,
         channel, account_id, external_user_id, display_phone
       )
       SELECT wa_id, $2, $3, $4, $5, $6, $7, $8 FROM accepted
       ON CONFLICT (wa_id) DO UPDATE SET
         last_inbound_at = EXCLUDED.last_inbound_at,
         last_inbound_wamid = EXCLUDED.last_inbound_wamid,
         channel = EXCLUDED.channel,
         account_id = EXCLUDED.account_id,
         external_user_id = EXCLUDED.external_user_id,
         display_phone = COALESCE(EXCLUDED.display_phone, conversations.display_phone)
       WHERE conversations.last_inbound_at IS NULL OR conversations.last_inbound_at <= EXCLUDED.last_inbound_at
     )
     SELECT wa_id FROM accepted`,
    [
      input.waId,
      input.ts,
      input.wamid,
      now,
      channel,
      accountId,
      externalUserId,
      input.displayPhone ?? null,
      input.idempotencyKey ?? input.wamid,
      input.text,
    ],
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

export type RestoredEntry = StoredMessage & { kind: "message" };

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
  await clearConversationAgentState(db, waId);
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

  // Tool rows remain an audit trail but are never replayed as current truth.
  // Durable product focus is restored from agent_state. Quote quantity and
  // quality batch are scoped to that exact product and are never live facts.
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

  const merged = prose.map((row) => row.entry);

  // A restored transcript must open on a customer message: a leading reply is
  // orphaned.
  while (merged.length > 0 && merged[0]!.direction !== "in") merged.shift();
  return merged;
}
