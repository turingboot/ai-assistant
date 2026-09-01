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

  it("keeps opaque LIDs for delivery and uses the phone JID for display", () => {
    const message = parseEvolutionWebhook(webhook({
      data: {
        key: {
          remoteJid: "12345@lid",
          remoteJidAlt: "8613800003333@s.whatsapp.net",
          fromMe: false,
          id: "lid-1",
        },
        message: { conversation: "hello" },
      },
    })).messages[0];
    expect(message).toMatchObject({
      externalUserId: "12345@lid",
      displayPhone: "8613800003333",
      waId: "evolution:customer-service-qr:12345@lid",
    });
    expect(parseEvolutionWebhook({
      event: "CONNECTION_UPDATE",
      instance: "customer-service-qr",
      data: { state: "open" },
    })).toMatchObject({ connectionState: "open", messages: [] });
  });
});

describe("createEvolutionClient", () => {
  it("uses the documented v2 sendText endpoint and apikey header", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("[]", {
        status: 200,
        headers: { "content-type": "application/json" },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ key: { id: "out-1" } }), {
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
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("http://evolution.internal:8080/chat/findChats/customer-service-qr");
    const [url, init] = fetchImpl.mock.calls[1]!;
    expect(url).toBe("http://evolution.internal:8080/message/sendText/customer-service-qr");
    expect(init?.headers).toMatchObject({ apikey: "secret-api-key" });
    expect(JSON.parse(String(init?.body))).toEqual({ number: "8613800001111", text: "*你好*" });
  });

  it("preserves an inbound LID when replying", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ key: { id: "out-lid" } }), {
      status: 201,
      headers: { "content-type": "application/json" },
    }));
    const client = createEvolutionClient({
      baseUrl: "http://evolution.internal:8080",
      apiKey: "secret-api-key",
      instance: "customer-service-qr",
      fetchImpl,
    });

    await expect(client.sendText("12345@lid", "hello")).resolves.toMatchObject({ sent: true });
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)))
      .toEqual({ number: "12345@lid", text: "hello" });
  });

  it("resolves and caches a phone JID's linked LID before sending", async () => {
    const chats = [{
      remoteJid: "12345@lid",
      lastMessage: { key: { remoteJidAlt: "8613800003333@s.whatsapp.net" } },
    }];
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify(chats), {
        status: 200,
        headers: { "content-type": "application/json" },
      }))
      .mockResolvedValue(new Response(JSON.stringify({ key: { id: "out-lid" } }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }));
    const client = createEvolutionClient({
      baseUrl: "http://evolution.internal:8080",
      apiKey: "secret-api-key",
      instance: "customer-service-qr",
      fetchImpl,
      sendMinIntervalMs: 1,
    });

    await client.sendText("8613800003333@s.whatsapp.net", "first");
    await client.sendText("8613800003333@s.whatsapp.net", "second");

    expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes("/chat/findChats/"))).toHaveLength(1);
    const sendBodies = fetchImpl.mock.calls
      .filter(([url]) => String(url).includes("/message/sendText/"))
      .map(([, init]) => JSON.parse(String(init?.body)) as unknown);
    expect(sendBodies).toEqual([
      { number: "12345@lid", text: "first" },
      { number: "12345@lid", text: "second" },
    ]);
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
