/** Evolution API v2 transport and MESSAGES_UPSERT parser. */
import { chunkText, formatForWhatsApp, type SendResult } from "./sender.js";
import {
  createOutboundGate,
  OutboundGateRejectedError,
  type OutboundGateHealth,
} from "./outboundGate.js";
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

    // Keep the LID as the delivery address when Baileys exposes one. Converting
    // it to the phone-number JID can make WhatsApp reject replies with async
    // error 463 even after Evolution accepted the sendText request. The phone
    // JID remains presentation-only so operators still see a familiar number.
    const alternateJid = asString(key.remoteJidAlt) ?? asString(item.remoteJidAlt);
    const senderPn = asString(key.senderPn) ?? asString(item.senderPn);
    const externalUserId = [remoteJid, alternateJid]
      .find((jid): jid is string => Boolean(jid?.endsWith("@lid"))) ?? remoteJid;
    const displayJid = senderPn
      ?? [remoteJid, alternateJid].find((jid): jid is string => Boolean(jid?.endsWith("@s.whatsapp.net")))
      ?? externalUserId;
    const address: ChannelAddress = {
      channel: "evolution",
      accountId: instance,
      externalUserId,
      displayPhone: displayPhoneFor(displayJid),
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

function linkedLidFromChats(payload: unknown, phoneJid: string): string | undefined {
  if (!Array.isArray(payload)) return undefined;
  for (const entry of payload) {
    const chat = asRecord(entry);
    const lid = asString(chat.remoteJid);
    if (!lid?.endsWith("@lid")) continue;
    const messageKey = asRecord(asRecord(chat.lastMessage).key);
    if (asString(messageKey.remoteJidAlt) === phoneJid) return lid;
  }
  return undefined;
}

export interface EvolutionClientOptions {
  baseUrl: string;
  apiKey: string;
  instance: string;
  timeoutMs?: number;
  sendMinIntervalMs?: number;
  breakerFailureThreshold?: number;
  breakerCooldownMs?: number;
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
  health?(): OutboundGateHealth;
  observeConnectionState?(state: string): void;
}

class EvolutionRequestError extends Error {
  constructor(
    readonly status: number | undefined,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "EvolutionRequestError";
  }
}

function retryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get("retry-after")?.trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

export function createEvolutionClient(options: EvolutionClientOptions): EvolutionClient {
  const {
    baseUrl,
    apiKey,
    instance,
    timeoutMs = 15_000,
    sendMinIntervalMs = 1_200,
    breakerFailureThreshold = 3,
    breakerCooldownMs = 5 * 60_000,
    fetchImpl = fetch,
  } = options;
  const root = baseUrl.replace(/\/+$/u, "");
  const headers = { apikey: apiKey, "content-type": "application/json" };
  const resolvedDeliveryTargets = new Map<string, string>();
  const gate = createOutboundGate({
    minIntervalMs: sendMinIntervalMs,
    failureThreshold: breakerFailureThreshold,
    cooldownMs: breakerCooldownMs,
  });

  async function request(path: string, init: RequestInit): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchImpl(`${root}${path}`, {
        ...init,
        headers: { ...headers, ...init.headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new EvolutionRequestError(
        undefined,
        error instanceof Error ? error.message : String(error),
      );
    }
    const raw = await response.text();
    if (!response.ok) {
      throw new EvolutionRequestError(
        response.status,
        `Evolution API ${response.status}: ${raw.slice(0, 300)}`,
        retryAfterMs(response),
      );
    }
    if (!raw) return {};
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return {};
    }
  }

  async function resolveDeliveryTarget(externalUserId: string): Promise<string> {
    if (!externalUserId.endsWith("@s.whatsapp.net")) return evolutionNumber(externalUserId);
    const cached = resolvedDeliveryTargets.get(externalUserId);
    if (cached) return cached;

    // Evolution v2.3.7 can replace an inbound LID with the phone JID in the
    // webhook payload even though its chat store retains the correct mapping.
    // Replies to that phone JID are accepted synchronously, then rejected by
    // WhatsApp with error 463. Resolve and cache the linked LID before sending.
    try {
      const chats = await request(`/chat/findChats/${encodeURIComponent(instance)}`, {
        method: "POST",
        body: "{}",
      });
      const lid = linkedLidFromChats(chats, externalUserId);
      if (lid) {
        resolvedDeliveryTargets.set(externalUserId, lid);
        return lid;
      }
    } catch {
      // A lookup outage must not hide the original send result. Fall back to
      // Evolution's documented plain-number input and let the send gate report.
    }
    return evolutionNumber(externalUserId);
  }

  return {
    instance,
    async sendText(externalUserId, text): Promise<SendResult> {
      if (!text.trim()) return { sent: false, reason: "空消息不发送" };
      const messageIds: string[] = [];
      try {
        const deliveryTarget = await resolveDeliveryTarget(externalUserId);
        for (const chunk of chunkText(formatForWhatsApp(text))) {
          const response = asRecord(await gate.execute(
            () => request(`/message/sendText/${encodeURIComponent(instance)}`, {
              method: "POST",
              body: JSON.stringify({ number: deliveryTarget, text: chunk }),
            }),
            (error) => {
              const requestError = error instanceof EvolutionRequestError ? error : undefined;
              const status = requestError?.status;
              return {
                ...(status !== undefined ? { status } : {}),
                ...(requestError?.retryAfterMs !== undefined
                  ? { retryAfterMs: requestError.retryAfterMs }
                  : {}),
                retryable: status === undefined || status === 429 || status >= 500,
              };
            },
          ));
          const messageId = asString(asRecord(response.key).id)
            ?? asString(asRecord(asRecord(response.message).key).id);
          if (messageId) messageIds.push(messageId);
        }
        return { sent: true, ...(messageIds.length > 0 ? { messageIds } : {}) };
      } catch (error) {
        const gateError = error instanceof OutboundGateRejectedError ? error : undefined;
        const requestError = error instanceof EvolutionRequestError ? error : undefined;
        const status = requestError?.status;
        const partial = messageIds.length > 0;
        const retryable = !partial && (
          Boolean(gateError)
          || status === 401
          || status === 403
          || status === 429
          || (status !== undefined && status >= 500)
        );
        return {
          sent: false,
          reason: `发送失败:${error instanceof Error ? error.message : String(error)}`,
          retryable,
          code: partial
            ? "partial_send"
            : gateError?.code
              ?? (status === 401 || status === 403
                ? "authorization_failed"
                : status === 429
                  ? "rate_limited"
                  : status !== undefined
                    ? `http_${status}`
                    : "network_error"),
          ...(gateError ? { retryAfterMs: gateError.retryAfterMs } : {}),
          ...(requestError?.retryAfterMs !== undefined
            ? { retryAfterMs: requestError.retryAfterMs }
            : {}),
          ...(messageIds.length > 0 ? { messageIds } : {}),
        };
      }
    },
    async connectionStatus(): Promise<EvolutionConnectionStatus> {
      const response = asRecord(await request(`/instance/connectionState/${encodeURIComponent(instance)}`, {
        method: "GET",
      }));
      const nested = asRecord(response.instance);
      const status = {
        state: asString(response.state)
          ?? asString(nested.state)
          ?? asString(nested.connectionStatus)
          ?? "unknown",
      };
      gate.observeConnectionState(status.state);
      return status;
    },
    health: () => gate.health(),
    observeConnectionState: (state) => gate.observeConnectionState(state),
  };
}
