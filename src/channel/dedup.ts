/**
 * wamid 去重(SPEC FR7.2)。
 *
 * Meta 在未收到 200 时会重试投递,最长 7 天。没有去重的话,一次网络抖动
 * 就会让同一条客户消息被处理多次——多跑一次模型、多发一条回复。
 *
 * 这是第一层(进程内、有界)。第二层是 messages.wamid 的 UNIQUE 约束,
 * 重启后仍然有效。
 */
export interface WamidDedup {
  /** 返回 true 表示这条 wamid 之前见过(应当丢弃) */
  seen(wamid: string): boolean;
}

export function createWamidDedup(capacity = 5000): WamidDedup {
  // Map 保持插入顺序,天然可做 FIFO 淘汰
  const store = new Map<string, true>();

  return {
    seen(wamid: string): boolean {
      if (store.has(wamid)) return true;

      store.set(wamid, true);
      if (store.size > capacity) {
        const oldest = store.keys().next();
        if (!oldest.done) store.delete(oldest.value);
      }
      return false;
    },
  };
}
