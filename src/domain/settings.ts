/**
 * 运行时设置(SPEC FR3.3 / FR4)。
 *
 * 存库而非环境变量,因为运营要能自己改且**立即生效**。读取方每次用时都查库,
 * 不缓存——和产品/价格一样,靠「没有缓存」保证即时生效。
 */
import type { LegacySynchronousDatabase as Db } from "../db/database.js";

export const SETTING_DEFAULTS = {
  delayMinMs: "2000",
  delayMaxMs: "6000",
  delayPerCharMs: "20",
  delayCapMs: "15000",
  debounceMs: "2500",
  /**
   * How many past messages a rebuilt session replays. The session-recycling
   * threshold is derived from this (see `sessionRebuildMessageLimit`) and is
   * deliberately not settable on its own.
   */
  contextMessageLimit: "20",
  shopName: "本店",
  /** Optional global reply-strategy markdown appended to the system prompt (language-neutral). */
  replyStrategy: "",
  /** Optional global multi-turn strategy markdown appended to the system prompt. */
  multiTurnStrategy: "",
} as const;

export type SettingKey = keyof typeof SETTING_DEFAULTS;

export function getSetting(db: Db, key: SettingKey, fallback?: string): string {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? fallback ?? SETTING_DEFAULTS[key];
}

export function getSettingNumber(db: Db, key: SettingKey, fallback?: number): number {
  const n = Number(getSetting(db, key, fallback?.toString()));
  return Number.isFinite(n) ? n : (fallback ?? Number(SETTING_DEFAULTS[key]));
}

export function setSetting(db: Db, key: SettingKey, value: string): void {
  db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

export function getAllSettings(db: Db): Record<SettingKey, string> {
  const result = {} as Record<SettingKey, string>;
  for (const key of Object.keys(SETTING_DEFAULTS) as SettingKey[]) {
    result[key] = getSetting(db, key);
  }
  return result;
}
