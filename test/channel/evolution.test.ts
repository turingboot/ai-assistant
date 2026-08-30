import { describe, expect, it, vi } from "vitest";
import { createEvolutionClient, parseEvolutionWebhook } from "../../src/channel/evolution.js";

function webhook(overrides: Record<string, unknown> = {}): unknown {
  return {
    event: "MESSAGES_UPSERT",
    instance: "customer-service-qr",
    data: {
      key: {
        remoteJid: "8613800001111@s.whatsapp.net",
        fromMe: false,
        id: "3EB0-message-1",
      },
      message: { conversation: "  这个产品多少钱？  " },
      messageTimestamp: 1_789_000_000,
    },
    ...overrides,
  };
}

describe("parseEvolutionWebhook", () => {
  it("normalizes a direct text message into an isolated Evolution conversation", () => {
    expect(parseEvolutionWebhook(webhook()).messages).toEqual([{
      channel: "evolution",
      accountId: "customer-service-qr",
      externalUserId: "8613800001111@s.whatsapp.net",
      displayPhone: "8613800001111",
      waId: "evolution:customer-service-qr:8613800001111@s.whatsapp.net",
      wamid: "3EB0-message-1",
      idempotencyKey: "evolution:customer-service-qr:3EB0-message-1",
      text: "这个产品多少钱？",
      timestamp: 1_789_000_000_000,
    }]);
  });

  it("accepts legacy event casing and extended text", () => {
    const result = parseEvolutionWebhook(webhook({
      event: "messages.upsert",
      data: {
        key: { remoteJid: "8613800002222@s.whatsapp.net", fromMe: false, id: "m2" },
        message: { extendedTextMessage: { text: "继续，100 个" } },
        messageTimestamp: 1_789_000_001,
      },
    }));
    expect(result.event).toBe("MESSAGES_UPSERT");
    expect(result.messages[0]?.text).toBe("继续，100 个");
  });

  it("unwraps disappearing and view-once message envelopes", () => {
    const ephemeral = parseEvolutionWebhook(webhook({
      data: {
        key: { remoteJid: "8613800002222@s.whatsapp.net", fromMe: false, id: "ephemeral-1" },
        message: {
          ephemeralMessage: {
            message: { extendedTextMessage: { text: "阅后即焚文字" } },
          },
        },
      },
    }));
    const nestedViewOnce = parseEvolutionWebhook(webhook({
      data: {
        key: { remoteJid: "8613800002222@s.whatsapp.net", fromMe: false, id: "view-once-1" },
        message: {
          ephemeralMessage: {
            message: {
              viewOnceMessageV2: {
                message: { conversation: "嵌套文字" },
              },
            },
          },
        },
      },
    }));

    expect(ephemeral.messages[0]?.text).toBe("阅后即焚文字");
    expect(nestedViewOnce.messages[0]?.text).toBe("嵌套文字");
  });

  it("ignores messages sent by the bot, groups, and non-text payloads", () => {
    for (const data of [
      { key: { remoteJid: "86138@s.whatsapp.net", fromMe: true, id: "a" }, message: { conversation: "self" } },
      { key: { remoteJid: "120363@g.us", fromMe: false, id: "b" }, message: { conversation: "group" } },
      { key: { remoteJid: "86138@s.whatsapp.net", fromMe: false, id: "c" }, message: { imageMessage: {} } },
    ]) {
      expect(parseEvolutionWebhook(webhook({ data })).messages).toEqual([]);
    }
  });

  it("uses senderPn for opaque LID contacts and reports connection updates", () => {
    const message = parseEvolutionWebhook(webhook({
      data: {
        key: { remoteJid: "12345@lid", senderPn: "8613800003333@s.whatsapp.net", fromMe: false, id: "lid-1" },
        message: { conversation: "hello" },
      },
    })).messages[0];
    expect(message?.externalUserId).toBe("8613800003333@s.whatsapp.net");
    expect(parseEvolutionWebhook({
      event: "CONNECTION_UPDATE",
      instance: "customer-service-qr",
      data: { state: "open" },
    })).toMatchObject({ connectionState: "open", messages: [] });
  });
});

describe("createEvolutionClient", () => {
  it("uses the documented v2 sendText endpoint and apikey header", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ key: { id: "out-1" } }), {
      status: 201,
      headers: { "content-type": "application/json" },
    }));
    const client = createEvolutionClient({
      baseUrl: "http://evolution.internal:8080/",
      apiKey: "secret-api-key",
      instance: "customer-service-qr",
      fetchImpl,
    });
    await expect(client.sendText("8613800001111@s.whatsapp.net", "**你好**")).resolves.toEqual({
      sent: true,
      messageIds: ["out-1"],
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("http://evolution.internal:8080/message/sendText/customer-service-qr");
    expect(init?.headers).toMatchObject({ apikey: "secret-api-key" });
    expect(JSON.parse(String(init?.body))).toEqual({ number: "8613800001111", text: "*你好*" });
  });

  it("returns a failed result without throwing when Evolution is unavailable", async () => {
    const client = createEvolutionClient({
      baseUrl: "http://evolution.internal:8080",
      apiKey: "key",
      instance: "instance",
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response("down", { status: 503 })),
    });
    await expect(client.sendText("8613800001111", "hello")).resolves.toMatchObject({ sent: false });
  });

  it("opens its account circuit after repeated provider failures", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response("down", { status: 503 }));
    const client = createEvolutionClient({
      baseUrl: "http://evolution.internal:8080",
      apiKey: "key",
      instance: "instance",
      fetchImpl,
      sendMinIntervalMs: 1,
      breakerFailureThreshold: 3,
      breakerCooldownMs: 60_000,
    });

    for (let index = 0; index < 3; index++) {
      await expect(client.sendText("8613800001111", `hello ${index}`)).resolves.toMatchObject({
        sent: false,
        retryable: true,
        code: "http_503",
      });
    }
    await expect(client.sendText("8613800001111", "blocked")).resolves.toMatchObject({
      sent: false,
      retryable: true,
      code: "circuit_open",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(client.health?.()).toMatchObject({ circuitState: "open", consecutiveFailures: 3 });
  });

  it("propagates Retry-After when Evolution rate limits sending", async () => {
    const client = createEvolutionClient({
      baseUrl: "http://evolution.internal:8080",
      apiKey: "key",
      instance: "instance",
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response("slow down", {
        status: 429,
        headers: { "retry-after": "12" },
      })),
    });
    await expect(client.sendText("8613800001111", "hello")).resolves.toMatchObject({
      sent: false,
      retryable: true,
      retryAfterMs: 12_000,
      code: "rate_limited",
    });
  });
});
