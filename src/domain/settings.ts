/**
 * 运行时设置(SPEC FR3.3 / FR4)。
 *
 * 存库而非环境变量,因为运营要能自己改且**立即生效**。读取方每次用时都查库,
 * 不缓存——和产品/价格一样,靠「没有缓存」保证即时生效。
 */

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


