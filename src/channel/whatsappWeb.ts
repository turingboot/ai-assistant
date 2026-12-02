import { existsSync } from "node:fs";
import { resolve } from "node:path";
import PQueue from "p-queue";
import { installWhatsAppWebMessageKeyCompatibility } from "./whatsappWebCompatibility.js";
import type { AppConfig } from "../config.js";
import { chunkText, formatForWhatsApp, type SendResult } from "./sender.js";
import { conversationKeyFor, idempotencyKeyFor, type NormalizedInboundMessage } from "./types.js";

export interface WebMessageId {
  _serialized?: string;
  fromMe?: boolean;
  remote?: string | { _serialized?: string };
  id?: string;
}

export interface WebMessage {
  id: WebMessageId;
  from: string;
  fromMe: boolean;
  body: string;
  type: string;
  timestamp: number;
  isStatus?: boolean;
}

export interface WebClient {
  on(event: string, listener: (...args: any[]) => void): unknown;
  initialize(): Promise<void>;
  prepareMessaging?(): Promise<void>;
  destroy(): Promise<void>;
  sendMessage(to: string, text: string): Promise<{ id: WebMessageId }>;
  getChatById(id: string): Promise<{ sendStateTyping(): Promise<void> }>;
}

export interface WhatsAppWebBridge {
  accountId: string;
  start(receive: (message: NormalizedInboundMessage) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
  sendText(to: string, text: string): Promise<SendResult>;
  sendTyping(to: string): Promise<void>;
  status(): { state: string; lastEventAt: number; error?: string };
}

/**
 * Newer WhatsApp Web builds no longer serialize MsgKey._serialized. Rebuild
 * its canonical key from stable fields instead of depending on minified keys
 * such as "$1". This is transport compatibility; Pi does not handle provider IDs.
 */
export function serializeWebMessageId(id: WebMessageId): string | undefined {
  if (typeof id._serialized === "string" && id._serialized) return id._serialized;
  const remote = typeof id.remote === "string" ? id.remote : id.remote?._serialized;
  if (typeof id.fromMe !== "boolean" || !remote || typeof id.id !== "string" || !id.id) return undefined;
  return `${id.fromMe}_${remote}_${id.id}`;
}

export function normalizeWebMessage(message: WebMessage, accountId: string): NormalizedInboundMessage | undefined {
  if (message.fromMe || message.id.fromMe || message.isStatus || message.type !== "chat") return undefined;
  // Keep opaque @lid identifiers: replacing them with a guessed phone breaks routing.
  const messageId = serializeWebMessageId(message.id);
  if (!/^\d+@(?:c\.us|lid)$/u.test(message.from) || !messageId || !message.body?.trim()) return undefined;
  if (!Number.isFinite(message.timestamp) || message.timestamp <= 0) return undefined;
  const address = { channel: "whatsapp-web" as const, accountId, externalUserId: message.from };
  return {
    ...address,
    waId: conversationKeyFor(address),
    wamid: messageId,
    idempotencyKey: idempotencyKeyFor(address.channel, accountId, messageId),
    ...(message.from.endsWith("@c.us") ? { displayPhone: message.from.split("@")[0]! } : {}),
    text: message.body.trim(),
    timestamp: message.timestamp * 1000,
  };
}

export function createWhatsAppWebBridge(options: {
  config: NonNullable<AppConfig["whatsappWeb"]>;
  onQr(qr: string): void;
  onError(error: unknown): void;
  clientFactory?: () => Promise<WebClient>;
}): WhatsAppWebBridge {
  const { config } = options;
  let client: WebClient | undefined;
  let state = "stopped";
  let lastEventAt = Date.now();
  let error: string | undefined;
  let stopping = false;
  const inbound = new PQueue({ concurrency: 1 });
  const outbound = new PQueue({ concurrency: 1 });
  const transport = new PQueue({ concurrency: 1, interval: 1_200, intervalCap: 1, strict: true });
  function update(next: string, reason?: string): void {
    state = next;
    lastEventAt = Date.now();
    error = reason;
  }
  return {
    accountId: config.accountId,
    status: () => ({ state, lastEventAt, ...(error ? { error } : {}) }),
    async start(receive): Promise<void> {
      if (client || stopping) throw new Error("WhatsApp Web bridge already started");
      update("starting");
      try {
        client = await (options.clientFactory ? options.clientFactory() : (async () => {
          const { default: wwebjs } = await import("whatsapp-web.js");
          const executablePath = config.executablePath
            ?? (process.platform === "darwin" && existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
              ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : undefined);
          const browserClient = new wwebjs.Client({
            authStrategy: new wwebjs.LocalAuth({ clientId: config.accountId, dataPath: resolve("data/whatsapp-web/auth") }),
            webVersionCache: { type: "local", path: resolve("data/whatsapp-web/cache") },
            puppeteer: { headless: config.headless, ...(executablePath ? { executablePath } : {}) },
          });
          return Object.assign(browserClient, {
            async prepareMessaging(): Promise<void> {
              if (!browserClient.pupPage) throw new Error("WhatsApp browser page is unavailable");
              await browserClient.pupPage.evaluate(installWhatsAppWebMessageKeyCompatibility);
            },
          }) as unknown as WebClient;
        })());
        client.on("qr", (qr: string) => { update("qr_required"); options.onQr(qr); });
        client.on("authenticated", () => update("authenticated"));
        client.on("ready", () => {
          if (!client?.prepareMessaging) { update("connected"); return; }
          update("initializing");
          void client.prepareMessaging().then(() => {
            if (!stopping && state === "initializing") update("connected");
          }).catch((cause: unknown) => {
            update("failed", cause instanceof Error ? cause.message : String(cause));
            options.onError(cause);
          });
        });
        client.on("auth_failure", (reason: string) => update("auth_failure", reason));
        client.on("disconnected", (reason: string) => update("disconnected", String(reason)));
        client.on("message", (raw: WebMessage) => {
          if (stopping || state !== "connected") return;
          const message = normalizeWebMessage(raw, config.accountId);
          if (!message) return;
          // The shared runtime persists/deduplicates before enqueueing its existing Pi agent.
          void inbound.add(() => receive(message)).catch(options.onError);
        });
        await client.initialize();
      } catch (cause) {
        update("failed", cause instanceof Error ? cause.message : String(cause));
        await client?.destroy().catch(options.onError);
        client = undefined;
        throw cause;
      }
    },
    async stop(): Promise<void> {
      stopping = true;
      await Promise.all([inbound.onIdle(), outbound.onIdle()]);
      try { await client?.destroy(); } finally { client = undefined; update("stopped"); }
    },
    async sendText(to, text): Promise<SendResult> {
      if (!/^\d+@(?:c\.us|lid)$/u.test(to)) return { sent: false, retryable: false, code: "invalid_recipient", reason: "不是一对一 WhatsApp 地址" };
      const chunks = chunkText(formatForWhatsApp(text));
      if (!chunks.length) return { sent: false, retryable: false, code: "empty_message", reason: "空消息不发送" };
      return (await outbound.add(async (): Promise<SendResult> => {
        if (stopping || state !== "connected" || !client) return { sent: false, retryable: true, code: "whatsapp_web_disconnected", reason: "本地 WhatsApp Web 未连接" };
        const messageIds: string[] = [];
        try {
          for (const chunk of chunks) {
            const sent = (await transport.add(() => client!.sendMessage(to, chunk)))!;
            const messageId = serializeWebMessageId(sent.id);
            if (!messageId) throw new Error("WhatsApp Web returned a message without a usable ID");
            messageIds.push(messageId);
          }
          return { sent: true, messageIds };
        } catch {
          // Browser errors can occur after WhatsApp accepted a message. The existing
          // durable worker holds network_error/partial_send instead of duplicating it.
          return { sent: false, messageIds, retryable: false, code: messageIds.length ? "partial_send" : "network_error", reason: "网页发送结果不确定，请在 WhatsApp 中检查" };
        }
      }))!;
    },
    async sendTyping(to): Promise<void> {
      if (state !== "connected" || !client || stopping) return;
      try { await (await client.getChatById(to)).sendStateTyping(); } catch { /* Best effort. */ }
    },
  };
}
