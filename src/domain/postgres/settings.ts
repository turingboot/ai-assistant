import type { SqlClient } from "../../db/postgres.js";
import { SETTING_DEFAULTS, type SettingKey } from "../settings.js";

export type { SettingKey };

export async function getSetting(db: SqlClient, key: SettingKey, fallback?: string): Promise<string> {
  const row = (await db.query<{ value: string }>("SELECT value FROM settings WHERE key = $1", [key])).rows[0];
  return row?.value ?? fallback ?? SETTING_DEFAULTS[key];
}

export async function getSettingNumber(db: SqlClient, key: SettingKey, fallback?: number): Promise<number> {
  const value = Number(await getSetting(db, key, fallback?.toString()));
  return Number.isFinite(value) ? value : (fallback ?? Number(SETTING_DEFAULTS[key]));
}

export async function setSetting(db: SqlClient, key: SettingKey, value: string): Promise<void> {
  await db.query(`INSERT INTO settings (key, value) VALUES ($1, $2)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, value]);
}

export async function getAllSettings(db: SqlClient): Promise<Record<SettingKey, string>> {
  const result = {} as Record<SettingKey, string>;
  for (const key of Object.keys(SETTING_DEFAULTS) as SettingKey[]) {
    result[key] = await getSetting(db, key);
  }
  return result;
}
