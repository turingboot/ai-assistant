/**
 * 会话与消息记录(SPEC FR7.4 / FR7.5 的支撑数据)。
 *
 * 两个用途:
 *  1. last_inbound_at / last_inbound_wamid → 24h 客服窗口守卫与 typing
 *  2. messages → 会话逐出后重建历史;wamid UNIQUE 兼作重启后的去重第二层
 */

export interface StoredMessage {
  direction: "in" | "out";
  text: string;
  ts: number;
}
