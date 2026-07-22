/**
 * 出站发送(SPEC FR7.3 / FR7.5)。
 *
 * 24 小时客服窗口:WhatsApp 只允许在客户最近一次来信后的 24 小时内自由回复,
 * 窗口外只能发已审核的模板消息(V1.0 不做)。这里留 0.5 小时安全边界,
 * 避免边界抖动导致违规发送。
 */
const CUSTOMER_SERVICE_WINDOW_MS = 23.5 * 60 * 60 * 1000;
export const WHATSAPP_TEXT_LIMIT = 4096;

export interface GraphPayload {
  messaging_product: "whatsapp";
  to?: string;
  type?: string;
  text?: { body: string; preview_url?: boolean };
  status?: string;
  message_id?: string;
  typing_indicator?: { type: "text" };
}

export interface SenderOptions {
  /** 实际调用 Graph API 的函数(便于测试注入) */
  graph(payload: GraphPayload): Promise<{ messageId: string }>;
  /** 该客户最近一条入站消息的时间,undefined 表示从未来信 */
  lastInboundAt(waId: string): number | undefined;
  /** 该客户最近一条入站消息的 wamid(typing 需要) */
  lastInboundWamid?(waId: string): string | undefined;
  now?(): number;
}

export interface SendResult {
  sent: boolean;
  messageIds?: string[];
  reason?: string;
}

export interface Sender {
  sendText(waId: string, text: string): Promise<SendResult>;
  sendTyping(waId: string): Promise<void>;
}

/** 按 WhatsApp 单条上限分段;尽量在换行处断开,避免把句子劈开 */
export function chunkText(text: string, limit = WHATSAPP_TEXT_LIMIT): string[] {
  if (text.trim().length === 0) return [];
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const breakAt = window.lastIndexOf("\n");
    // 换行位置太靠前(不足半段)就不用,免得切出一堆碎片
    const cut = breakAt > limit / 2 ? breakAt + 1 : limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

export function createSender(options: SenderOptions): Sender {
  const { graph, lastInboundAt, lastInboundWamid, now = Date.now } = options;

  return {
    async sendText(waId, text): Promise<SendResult> {
      if (text.trim().length === 0) {
        return { sent: false, reason: "空消息不发送" };
      }

      const last = lastInboundAt(waId);
      if (last === undefined) {
        return { sent: false, reason: "该客户没有入站记录,24 小时客服窗口未开启,不主动触达" };
      }
      if (now() - last > CUSTOMER_SERVICE_WINDOW_MS) {
        return { sent: false, reason: "超出 24 小时客服窗口,不能主动发消息(V1.0 不含模板消息)" };
      }

      const messageIds: string[] = [];
      try {
        for (const chunk of chunkText(text)) {
          const { messageId } = await graph({
            messaging_product: "whatsapp",
            to: waId,
            type: "text",
            text: { body: chunk, preview_url: false },
          });
          messageIds.push(messageId);
        }
      } catch (error) {
        return {
          sent: false,
          reason: `发送失败:${error instanceof Error ? error.message : String(error)}`,
          ...(messageIds.length > 0 ? { messageIds } : {}),
        };
      }

      return { sent: true, messageIds };
    },

    async sendTyping(waId): Promise<void> {
      const wamid = lastInboundWamid?.(waId);
      if (!wamid) return;
      try {
        // 已读回执与「正在输入」一次请求带过去,和 hermes 的做法一致
        await graph({
          messaging_product: "whatsapp",
          status: "read",
          message_id: wamid,
          typing_indicator: { type: "text" },
        });
      } catch {
        // typing 是锦上添花,失败不能影响正常回复(Meta 常见 131009 错误码)
      }
    },
  };
}
