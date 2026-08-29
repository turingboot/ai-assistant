import type { SqlClient } from "../../db/postgres.js";
import type { ChannelKind } from "../../channel/types.js";

interface ChannelInstanceRow {
  channel: ChannelKind;
  account_id: string;
  state: string;
  last_event_at: string;
  last_error: string | null;
}

export interface StoredChannelInstance {
  channel: ChannelKind;
  accountId: string;
  state: string;
  lastEventAt: number;
  lastError: string | null;
}

export async function upsertChannelInstanceStatus(
  db: SqlClient,
  input: { channel: ChannelKind; accountId: string; state: string; lastError?: string | null },
): Promise<void> {
  await db.query(
    `INSERT INTO channel_instances (channel, account_id, state, last_event_at, last_error)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (channel, account_id) DO UPDATE SET
       state = EXCLUDED.state,
       last_event_at = EXCLUDED.last_event_at,
       last_error = EXCLUDED.last_error`,
    [input.channel, input.accountId, input.state, Date.now(), input.lastError ?? null],
  );
}

export async function listChannelInstances(db: SqlClient): Promise<StoredChannelInstance[]> {
  const rows = (await db.query<ChannelInstanceRow>(
    `SELECT channel, account_id, state, last_event_at, last_error
     FROM channel_instances ORDER BY channel, account_id`,
  )).rows;
  return rows.map((row) => ({
    channel: row.channel,
    accountId: row.account_id,
    state: row.state,
    lastEventAt: Number(row.last_event_at),
    lastError: row.last_error,
  }));
}

