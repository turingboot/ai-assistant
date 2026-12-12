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
  /** 同步记入已成功处理的消息，返回 true 表示之前已经记入。 */
  seen(wamid: string): boolean;
  /** 同一 wamid 的交接串行执行，成功后才去重。返回 false 表示已由其他投递处理。 */
  dispatchOnce(wamid: string, handoff: () => void | Promise<void>): Promise<boolean>;
}

export function createWamidDedup(capacity = 5000): WamidDedup {
  // Map 保持插入顺序,天然可做 FIFO 淘汰
  const store = new Map<string, true>();
  const pending = new Map<string, Promise<boolean>>();

  function seen(wamid: string): boolean {
    if (store.has(wamid)) return true;

    store.set(wamid, true);
    if (store.size > capacity) {
      const oldest = store.keys().next();
      if (!oldest.done) store.delete(oldest.value);
    }
    return false;
  }

  return {
    seen,
    async dispatchOnce(wamid, handoff) {
      if (store.has(wamid)) return false;

      const deliver = async () => {
        await handoff();
        seen(wamid);
        return true;
      };
      // A concurrent redelivery can take over only if its predecessor failed.
      // Each request gets at most one attempt, including synchronous failures.
      const prior = pending.get(wamid);
      const current = prior ? prior.then(() => false, deliver) : Promise.resolve().then(deliver);
      pending.set(wamid, current);
      try {
        return await current;
      } finally {
        if (pending.get(wamid) === current) pending.delete(wamid);
      }
    },
  };
}
