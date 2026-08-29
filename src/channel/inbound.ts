/**
 * 入站 webhook 载荷解析(SPEC FR7.2)。
 *
 * 原则:任何畸形载荷都不能让服务抛错。签名已经证明请求来自 Meta,
 * 解析失败只说明这是我们不关心的事件类型(状态回执、非文本消息等),
 * 安全跳过即可——抛错反而会让 Meta 收不到 200 而不停重试。
 */
export interface InboundTextMessage {
  waId: string;
  wamid: string;
  /** Meta phone-number id, when included in webhook metadata. */
  accountId?: string;
  text: string;
  /** UNIX 毫秒 */
  timestamp: number;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export function parseInboundMessages(payload: unknown): InboundTextMessage[] {
  const result: InboundTextMessage[] = [];

  for (const entry of asArray(asRecord(payload).entry)) {
    for (const change of asArray(asRecord(entry).changes)) {
      const value = asRecord(asRecord(change).value);
      const accountId = asRecord(value.metadata).phone_number_id;
      for (const raw of asArray(value.messages)) {
        const message = asRecord(raw);

        // V1.0 只处理一对一文本消息
        if (message.type !== "text") continue;
        if (message.group_id !== undefined) continue;

        const waId = typeof message.from === "string" ? message.from : undefined;
        const wamid = typeof message.id === "string" ? message.id : undefined;
        const text = asRecord(message.text).body;
        if (!waId || !wamid || typeof text !== "string" || text.trim().length === 0) continue;

        const tsSeconds = Number(message.timestamp);
        result.push({
          waId,
          wamid,
          ...(typeof accountId === "string" && accountId ? { accountId } : {}),
          text: text.trim(),
          timestamp: Number.isFinite(tsSeconds) ? tsSeconds * 1000 : Date.now(),
        });
      }
    }
  }

  return result;
}
