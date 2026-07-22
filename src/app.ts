import { Hono } from "hono";
import type { AppConfig } from "./config.js";
import { createLogger } from "./log.js";
import { verifySubscription } from "./channel/verify.js";
import { verifyWebhookSignature } from "./channel/signature.js";
import { createWamidDedup } from "./channel/dedup.js";
import { parseInboundMessages, type InboundTextMessage } from "./channel/inbound.js";

/** Meta 的 webhook 载荷远小于此;超出一律拒收,避免被当成上传接口 */
const MAX_PAYLOAD_BYTES = 3 * 1024 * 1024;

export interface AppDeps {
  /** 收到一条客户文本消息时调用(必须立即返回,真正的处理交给调度器) */
  onMessage(message: InboundTextMessage): void;
}

export function createApp(config: AppConfig, deps: AppDeps = { onMessage: () => {} }): Hono {
  const log = createLogger(config.logLevel);
  const dedup = createWamidDedup();
  const app = new Hono();

  app.get("/health", (c) => c.text("ok"));

  app.get("/webhook", (c) => {
    const result = verifySubscription(
      {
        mode: c.req.query("hub.mode"),
        verifyToken: c.req.query("hub.verify_token"),
        challenge: c.req.query("hub.challenge"),
      },
      config.whatsapp.verifyToken,
    );
    if (!result.ok) {
      log.warn({ query: c.req.query() }, "webhook verify rejected");
      return c.text("forbidden", 403);
    }
    log.info("webhook verify handshake ok");
    return c.text(result.challenge, 200);
  });

  /**
   * 入站管线。顺序不可调换:
   *   体积 → app_secret → 验签(先于解析)→ 解析 → 去重 → 异步派发 → 200
   *
   * 签名通过后**恒返回 200**:Meta 收不到 200 会重试最长 7 天,
   * 下游的任何异常都不该被放大成重复处理。
   */
  app.post("/webhook", async (c) => {
    const raw = await c.req.text();

    if (Buffer.byteLength(raw, "utf8") > MAX_PAYLOAD_BYTES) {
      log.warn({ bytes: raw.length }, "webhook payload too large");
      return c.text("payload too large", 413);
    }

    if (!config.whatsapp.appSecret) {
      log.error("WHATSAPP_APP_SECRET 未配置,拒收 webhook(不能放行未验证请求)");
      return c.text("webhook not configured", 503);
    }

    if (!verifyWebhookSignature(raw, c.req.header("x-hub-signature-256"), config.whatsapp.appSecret)) {
      log.warn("webhook signature invalid");
      return c.text("invalid signature", 401);
    }

    // 签名已通过 —— 从这里开始无论如何都回 200
    try {
      const payload: unknown = JSON.parse(raw);
      for (const message of parseInboundMessages(payload)) {
        if (dedup.seen(message.wamid)) {
          log.debug({ wamid: message.wamid }, "duplicate wamid ignored");
          continue;
        }
        log.info({ waId: message.waId, wamid: message.wamid }, "inbound message");
        deps.onMessage(message);
      }
    } catch (error) {
      // 解析或派发失败都只记录:回 500 会招来 Meta 的重试风暴
      log.error({ err: error }, "webhook dispatch failed (swallowed to avoid Meta retries)");
    }

    return c.text("ok", 200);
  });

  return app;
}
