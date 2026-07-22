/**
 * Meta Graph API 客户端(生产用)。测试里用假实现替换整个函数。
 */
import type { GraphPayload } from "./sender.js";

const GRAPH_VERSION = "v21.0";

export interface GraphClientOptions {
  accessToken: string;
  phoneNumberId: string;
  timeoutMs?: number;
}

export function createGraphClient(options: GraphClientOptions) {
  const { accessToken, phoneNumberId, timeoutMs = 15000 } = options;
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`;

  return async function graph(payload: GraphPayload): Promise<{ messageId: string }> {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`Graph API ${response.status}: ${detail.slice(0, 300)}`);
    }

    const body = (await response.json()) as { messages?: Array<{ id?: string }> };
    return { messageId: body.messages?.[0]?.id ?? "" };
  };
}
