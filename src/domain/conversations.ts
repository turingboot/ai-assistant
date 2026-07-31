/**
 * 会话与消息记录(SPEC FR7.4 / FR7.5 的支撑数据)。
 *
 * 两个用途:
 *  1. last_inbound_at / last_inbound_wamid → 24h 客服窗口守卫与 typing
 *  2. messages → 会话逐出后重建历史;wamid UNIQUE 兼作重启后的去重第二层
 */
import type { LegacySynchronousDatabase as Db } from "../db/database.js";

export interface StoredMessage {
  direction: "in" | "out";
  text: string;
  ts: number;
}

export function recordInbound(
  db: Db,
  input: { waId: string; wamid: string; text: string; ts: number },
): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO conversations (wa_id, last_inbound_at, last_inbound_wamid, created_at)
     VALUES (@waId, @ts, @wamid, @now)
     ON CONFLICT(wa_id) DO UPDATE SET
       last_inbound_at = excluded.last_inbound_at,
       last_inbound_wamid = excluded.last_inbound_wamid`,
  ).run({ waId: input.waId, ts: input.ts, wamid: input.wamid, now });

  // wamid 冲突说明是重投,忽略即可(去重第二层,重启后仍有效)
  db.prepare(
    `INSERT OR IGNORE INTO messages (wa_id, wamid, direction, text, ts)
     VALUES (?, ?, 'in', ?, ?)`,
  ).run(input.waId, input.wamid, input.text, input.ts);
}

export function recordOutbound(db: Db, input: { waId: string; text: string }): void {
  db.prepare(
    `INSERT INTO messages (wa_id, wamid, direction, text, ts) VALUES (?, NULL, 'out', ?, ?)`,
  ).run(input.waId, input.text, Date.now());
}

export function getLastInboundAt(db: Db, waId: string): number | undefined {
  const row = db.prepare("SELECT last_inbound_at FROM conversations WHERE wa_id = ?").get(waId) as
    | { last_inbound_at: number | null }
    | undefined;
  return row?.last_inbound_at ?? undefined;
}

export function getLastInboundWamid(db: Db, waId: string): string | undefined {
  const row = db.prepare("SELECT last_inbound_wamid FROM conversations WHERE wa_id = ?").get(waId) as
    | { last_inbound_wamid: string | null }
    | undefined;
  return row?.last_inbound_wamid ?? undefined;
}

/** 取最近 N 轮历史,用于会话被 LRU 逐出后重建上下文 */
export function getRecentMessages(db: Db, waId: string, limit: number): StoredMessage[] {
  const rows = db
    .prepare("SELECT direction, text, ts FROM messages WHERE wa_id = ? ORDER BY id DESC LIMIT ?")
    .all(waId, limit) as Array<{ direction: "in" | "out"; text: string; ts: number }>;
  return rows.reverse();
}
