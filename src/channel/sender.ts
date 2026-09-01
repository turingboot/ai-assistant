/**
 * 出站发送(SPEC FR7.3 / FR7.5)。
 *
 * 24 小时客服窗口:WhatsApp 只允许在客户最近一次来信后的 24 小时内自由回复,
 * 窗口外只能发已审核的模板消息(V1.0 不做)。这里留 0.5 小时安全边界,
 * 避免边界抖动导致违规发送。
 */
export const CUSTOMER_SERVICE_WINDOW_MS = 23.5 * 60 * 60 * 1000;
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
  lastInboundAt(waId: string): number | undefined | Promise<number | undefined>;
  /** 该客户最近一条入站消息的 wamid(typing 需要) */
  lastInboundWamid?(waId: string): string | undefined | Promise<string | undefined>;
  now?(): number;
}

export interface SendResult {
  sent: boolean;
  messageIds?: string[];
  reason?: string;
  /** Whether a durable outbound job may be attempted again later. */
  retryable?: boolean;
  /** Earliest useful retry delay when the provider exposes one. */
  retryAfterMs?: number;
  /** Stable machine-readable reason used by the delivery worker. */
  code?: string;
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

function numberUnorderedLists(lines: string[]): string[] {
  const output: string[] = [];
  for (let index = 0; index < lines.length;) {
    const first = lines[index]?.match(/^\s*[-+*•·]\s+(.+)$/u);
    if (!first) {
      output.push(lines[index]!);
      index++;
      continue;
    }

    const items: string[] = [];
    while (index < lines.length) {
      const match = lines[index]?.match(/^\s*[-+*•·]\s+(.+)$/u);
      if (!match) break;
      items.push(match[1]!);
      index++;
    }
    if (items.length < 2) {
      output.push(lines[index - 1]!);
      continue;
    }
    output.push(...items.map((item, itemIndex) => `${itemIndex + 1}. ${item}`));
  }
  return output;
}

/**
 * WhatsApp supports inline emphasis but not Markdown headings or tables.
 * This is presentation-only: it never adds, removes, or changes facts.
 */
export function formatForWhatsApp(text: string): string {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  const formatted: string[] = [];
  for (let index = 0; index < lines.length;) {
    const line = lines[index]!;
    if (!/^\s*\|.*\|\s*$/u.test(line)) {
      formatted.push(line.replace(/^\s{0,3}#{1,6}\s+/u, ""));
      index++;
      continue;
    }
    const table: string[][] = [];
    while (index < lines.length && /^\s*\|.*\|\s*$/u.test(lines[index]!)) {
      const cells = lines[index]!.trim().slice(1, -1).split("|").map((cell) => cell.trim());
      if (!cells.every((cell) => /^:?-{3,}:?$/u.test(cell))) table.push(cells);
      index++;
    }
    const [header, ...rows] = table;
    if (!header || rows.length === 0) {
      formatted.push(...table.map((row) => row.join(" · ")));
      continue;
    }
    for (const row of rows) {
      formatted.push(row.map((value, column) => `${header[column] ?? `Column ${column + 1}`}: ${value}`).join(" · "));
    }
  }
  return numberUnorderedLists(formatted).join("\n")
    // Asterisks between letters or digits are multiplication signs in product
    // specifications (for example 20mg*10vials), not emphasis delimiters.
    // Normalizing them first keeps them from breaking WhatsApp's *bold* syntax.
    .replace(/(?<=[\p{L}\p{N}])\*(?=[\p{L}\p{N}])/gu, "×")
    .replace(/\*\*([^\n]+?)\*\*/gu, "*$1*")
    .replace(/~~([^~]+)~~/gu, "~$1~")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

export function createSender(options: SenderOptions): Sender {
  const { graph, lastInboundAt, lastInboundWamid, now = Date.now } = options;

  return {
    async sendText(waId, text): Promise<SendResult> {
      if (text.trim().length === 0) {
        return { sent: false, reason: "空消息不发送" };
      }

      const last = await lastInboundAt(waId);
      if (last === undefined) {
        return {
          sent: false,
          reason: "该客户没有入站记录,24 小时客服窗口未开启,不主动触达",
          retryable: false,
          code: "customer_window_closed",
        };
      }
      if (now() - last > CUSTOMER_SERVICE_WINDOW_MS) {
        return {
          sent: false,
          reason: "超出 24 小时客服窗口,不能主动发消息(V1.0 不含模板消息)",
          retryable: false,
          code: "customer_window_closed",
        };
      }

      const messageIds: string[] = [];
      try {
        for (const chunk of chunkText(formatForWhatsApp(text))) {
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
          retryable: true,
          code: "provider_error",
          ...(messageIds.length > 0 ? { messageIds } : {}),
        };
      }

      return { sent: true, messageIds };
    },

    async sendTyping(waId): Promise<void> {
      const wamid = await lastInboundWamid?.(waId);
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
