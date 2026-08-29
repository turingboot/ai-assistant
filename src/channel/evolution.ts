/** Evolution API v2 transport and MESSAGES_UPSERT parser. */
import { chunkText, formatForWhatsApp, type SendResult } from "./sender.js";
import {
  conversationKeyFor,
  idempotencyKeyFor,
  type ChannelAddress,
  type NormalizedInboundMessage,
} from "./types.js";

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const MESSAGE_WRAPPERS = [
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
] as const;

function firstText(message: Record<string, unknown>, depth = 0): string | undefined {
  const direct = asString(message.conversation)
    ?? asString(asRecord(message.extendedTextMessage).text);
  if (direct || depth >= 6) return direct;
  for (const wrapper of MESSAGE_WRAPPERS) {
    const envelope = message[wrapper];
    if (typeof envelope !== "object" || envelope === null) continue;
    const nested = (envelope as Record<string, unknown>).message;
    if (typeof nested !== "object" || nested === null) continue;
    const text = firstText(nested as Record<string, unknown>, depth + 1);
    if (text) return text;
  }
  return undefined;
}

function messageTimestamp(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return Date.now();
  return numeric > 10_000_000_000 ? numeric : numeric * 1000;
}

function displayPhoneFor(jid: string): string {
  return jid.replace(/@(s\.whatsapp\.net|lid)$/u, "").split(":", 1)[0] ?? jid;
}

function isDirectChat(jid: string): boolean {
  return jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid") || /^\+?\d{6,20}$/u.test(jid);
}

export interface EvolutionWebhookResult {
  event: string;
  instance: string | undefined;
  messages: NormalizedInboundMessage[];
  connectionState?: string;
}

/**
 * Evolution has changed the event casing between releases; accept both the
 * documented MESSAGES_UPSERT and the legacy messages.upsert spelling.
 */
export function parseEvolutionWebhook(payload: unknown): EvolutionWebhookResult {
  const root = asRecord(payload);
  const event = asString(root.event) ?? "";
  const normalizedEvent = event.replaceAll(".", "_").toUpperCase();
  const instance = asString(root.instance);
  const data = asRecord(root.data);

  if (normalizedEvent === "CONNECTION_UPDATE") {
    return {
      event: normalizedEvent,
      instance,
      messages: [],
      ...(asString(data.state) ? { connectionState: asString(data.state) } : {}),
    };
  }
  if (normalizedEvent !== "MESSAGES_UPSERT" || !instance) {
    return { event: normalizedEvent, instance, messages: [] };
  }

  // Current Evolution v2 sends one object. Accept an array for older gateways.
  const entries = Array.isArray(root.data) ? root.data : [root.data];
  const messages: NormalizedInboundMessage[] = [];
  for (const entry of entries) {
    const item = asRecord(entry);
    const key = asRecord(item.key);
    if (key.fromMe === true) continue;

    const remoteJid = asString(key.remoteJid);
    const externalMessageId = asString(key.id);
    const text = firstText(asRecord(item.message));
    if (!remoteJid || !externalMessageId || !text || !isDirectChat(remoteJid)) continue;

    // Newer Baileys payloads may use an opaque @lid address. senderPn is the
    // stable phone JID when Evolution exposes it; otherwise retain the LID.
    const senderPn = asString(key.senderPn) ?? asString(item.senderPn);
    const externalUserId = remoteJid.endsWith("@lid") && senderPn ? senderPn : remoteJid;
    const address: ChannelAddress = {
      channel: "evolution",
      accountId: instance,
      externalUserId,
      displayPhone: displayPhoneFor(externalUserId),
    };
    messages.push({
      ...address,
      waId: conversationKeyFor(address),
      wamid: externalMessageId,
      idempotencyKey: idempotencyKeyFor("evolution", instance, externalMessageId),
      text,
      timestamp: messageTimestamp(item.messageTimestamp),
    });
  }
  return { event: normalizedEvent, instance, messages };
}

function evolutionNumber(externalUserId: string): string {
  if (externalUserId.endsWith("@s.whatsapp.net")) return displayPhoneFor(externalUserId);
  return externalUserId;
}

export interface EvolutionClientOptions {
  baseUrl: string;
  apiKey: string;
  instance: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface EvolutionConnectionStatus {
  state: string;
  detail?: string;
}

export interface EvolutionClient {
  readonly instance: string;
  sendText(externalUserId: string, text: string): Promise<SendResult>;
  connectionStatus(): Promise<EvolutionConnectionStatus>;
}

export function createEvolutionClient(options: EvolutionClientOptions): EvolutionClient {
  const {
    baseUrl,
    apiKey,
    instance,
    timeoutMs = 15_000,
    fetchImpl = fetch,
  } = options;
  const root = baseUrl.replace(/\/+$/u, "");
  const headers = { apikey: apiKey, "content-type": "application/json" };

  async function request(path: string, init: RequestInit): Promise<unknown> {
    const response = await fetchImpl(`${root}${path}`, {
      ...init,
      headers: { ...headers, ...init.headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(`Evolution API ${response.status}: ${raw.slice(0, 300)}`);
    if (!raw) return {};
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return {};
    }
  }

  return {
    instance,
    async sendText(externalUserId, text): Promise<SendResult> {
      if (!text.trim()) return { sent: false, reason: "空消息不发送" };
      const messageIds: string[] = [];
      try {
        for (const chunk of chunkText(formatForWhatsApp(text))) {
          const response = asRecord(await request(`/message/sendText/${encodeURIComponent(instance)}`, {
            method: "POST",
            body: JSON.stringify({ number: evolutionNumber(externalUserId), text: chunk }),
          }));
          const messageId = asString(asRecord(response.key).id)
            ?? asString(asRecord(asRecord(response.message).key).id);
          if (messageId) messageIds.push(messageId);
        }
        return { sent: true, ...(messageIds.length > 0 ? { messageIds } : {}) };
      } catch (error) {
        return {
          sent: false,
          reason: `发送失败:${error instanceof Error ? error.message : String(error)}`,
          ...(messageIds.length > 0 ? { messageIds } : {}),
        };
      }
    },
    async connectionStatus(): Promise<EvolutionConnectionStatus> {
      const response = asRecord(await request(`/instance/connectionState/${encodeURIComponent(instance)}`, {
        method: "GET",
      }));
      const nested = asRecord(response.instance);
      return {
        state: asString(response.state)
          ?? asString(nested.state)
          ?? asString(nested.connectionStatus)
          ?? "unknown",
      };
    },
  };
}
