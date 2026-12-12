import { Hono } from "hono";
import { timingSafeEqual } from "node:crypto";
import type { AppConfig } from "./config.js";
import { createLogger } from "./log.js";
import { verifySubscription } from "./channel/verify.js";
import { verifyWebhookSignature } from "./channel/signature.js";
import { createWamidDedup } from "./channel/dedup.js";
import { parseInboundMessages, type InboundTextMessage } from "./channel/inbound.js";
import { parseEvolutionWebhook } from "./channel/evolution.js";
import { idempotencyKeyFor, type NormalizedInboundMessage } from "./channel/types.js";

/** Meta 的 webhook 载荷远小于此;超出一律拒收,避免被当成上传接口 */
const MAX_PAYLOAD_BYTES = 3 * 1024 * 1024;

export interface AppDeps {
  /**
   * Resolve after durable handoff. The dispatcher runs the model off-handler.
   */
  onMessage(message: NormalizedInboundMessage): void | Promise<void>;
  onEvolutionStatus?(instance: string, state: string): void | Promise<void>;
}

function authenticatedBearer(header: string | undefined, expected: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const actualBuffer = Buffer.from(header.slice(7));
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

function normalizeMetaMessage(message: InboundTextMessage, accountId: string): NormalizedInboundMessage {
  return {
    ...message,
    channel: "meta",
    accountId,
    externalUserId: message.waId,
    displayPhone: message.waId,
    idempotencyKey: idempotencyKeyFor("meta", accountId, message.wamid),
  };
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
        try {
          const accepted = await dedup.dispatchOnce(message.wamid, () => {
            log.info({ waId: message.waId, wamid: message.wamid }, "inbound message");
            return deps.onMessage(normalizeMetaMessage(
              message,
              message.accountId ?? config.whatsapp.phoneNumberId ?? "legacy-meta",
            ));
          });
          if (!accepted) log.debug({ wamid: message.wamid }, "duplicate wamid ignored");
        } catch (error) {
          // Batch mates have independent delivery IDs and still need their own handoff.
          log.error({ err: error, wamid: message.wamid }, "webhook message handoff failed");
        }
      }
    } catch (error) {
      log.error({ err: error }, "webhook parsing failed");
    }

    return c.text("ok", 200);
  });

  if (config.evolution) {
    app.post("/webhook/evolution", async (c) => {
      if (!authenticatedBearer(c.req.header("authorization"), config.evolution!.webhookToken)) {
        log.warn("Evolution webhook authentication rejected");
        return c.text("unauthorized", 401);
      }

      const raw = await c.req.text();
      if (Buffer.byteLength(raw, "utf8") > MAX_PAYLOAD_BYTES) {
        log.warn({ bytes: raw.length }, "Evolution webhook payload too large");
        return c.text("payload too large", 413);
      }

      // Evolution retries failed webhooks. Unlike Meta's mandated always-200
      // path, durable database idempotency lets us return 503 when persistence
      // fails without creating repeated Agent turns.
      try {
        const parsed = parseEvolutionWebhook(JSON.parse(raw) as unknown);
        if (parsed.instance && parsed.instance !== config.evolution!.instance) {
          log.warn({ instance: parsed.instance }, "Evolution webhook instance ignored");
          return c.text("ok", 200);
        }
        if (parsed.instance && parsed.connectionState) {
          await deps.onEvolutionStatus?.(parsed.instance, parsed.connectionState);
        }
        for (const message of parsed.messages) {
          log.info({
            channel: "evolution",
            instance: message.accountId,
            waId: message.waId,
            wamid: message.wamid,
          }, "inbound message");
          await deps.onMessage(message);
        }
      } catch (error) {
        log.error({ err: error }, "Evolution webhook dispatch failed; requesting retry");
        return c.text("retry later", 503);
      }
      return c.text("ok", 200);
    });
  }

  return app;
}
