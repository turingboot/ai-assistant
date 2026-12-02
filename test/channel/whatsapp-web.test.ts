import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { installWhatsAppWebMessageKeyCompatibility } from "../../src/channel/whatsappWebCompatibility.js";
import { createWhatsAppWebBridge, normalizeWebMessage, serializeWebMessageId, type WebClient, type WebMessage } from "../../src/channel/whatsappWeb.js";

const raw: WebMessage = {
  id: { _serialized: "in-1" }, from: "8613800001111@c.us", fromMe: false,
  type: "chat", body: " hello ", timestamp: 1_800_000_000,
};

function harness() {
  const events = new EventEmitter();
  const client: WebClient = {
    on: (event, listener) => events.on(event, listener),
    initialize: vi.fn(async () => {}), destroy: vi.fn(async () => {}),
    sendMessage: vi.fn(async () => ({ id: { _serialized: "out-1" } })),
    getChatById: vi.fn(async () => ({ sendStateTyping: async () => {} })),
  };
  const onQr = vi.fn();
  const onError = vi.fn();
  const receive = vi.fn(async () => {});
  const bridge = createWhatsAppWebBridge({
    config: { accountId: "local", headless: false },
    clientFactory: async () => client, onQr, onError,
  });
  return { events, client, bridge, onQr, onError, receive };
}

describe("WhatsApp Web channel", () => {
  it("namespaces identities and preserves native message ids", () => {
    expect(normalizeWebMessage(raw, "local")).toMatchObject({
      channel: "whatsapp-web", waId: "whatsapp-web:local:8613800001111@c.us",
      idempotencyKey: "whatsapp-web:local:in-1", wamid: "in-1", text: "hello",
      timestamp: raw.timestamp * 1000, displayPhone: "8613800001111",
    });
    const lid = normalizeWebMessage({ ...raw, from: "123456@lid" }, "local");
    expect(lid?.externalUserId).toBe("123456@lid");
    expect(lid?.displayPhone).toBeUndefined();
  });

  it("accepts current WhatsApp MsgKey fields without _serialized", () => {
    const id = { fromMe: false, remote: "123456@lid", id: "ACCAF1029DE3D42CF6EAB06BF169579F" };
    const message = normalizeWebMessage({ ...raw, from: "123456@lid", id }, "local");
    expect(message?.wamid).toBe("false_123456@lid_ACCAF1029DE3D42CF6EAB06BF169579F");
    expect(message?.idempotencyKey).toBe(`whatsapp-web:local:${message?.wamid}`);
    expect(serializeWebMessageId({ ...id, remote: { _serialized: "123456@lid" } })).toBe(message?.wamid);
    expect(serializeWebMessageId({ fromMe: false, id: "missing-remote" })).toBeUndefined();
  });

  it("records an outgoing message ID when the provider omits _serialized", async () => {
    const h = harness();
    await h.bridge.start(h.receive);
    h.events.emit("ready");
    vi.mocked(h.client.sendMessage).mockResolvedValueOnce({
      id: { fromMe: true, remote: "123456@lid", id: "out-native" },
    });
    expect(await h.bridge.sendText("123456@lid", "hello")).toMatchObject({
      sent: true, messageIds: ["true_123456@lid_out-native"],
    });
    await h.bridge.stop();
  });

  it.each([
    { fromMe: true }, { id: { _serialized: "own", fromMe: true } },
    { from: "123@g.us" }, { from: "status@broadcast" }, { isStatus: true },
    { type: "image" }, { body: " " }, { timestamp: NaN },
  ])("ignores unsupported/self messages: %o", (change) => {
    expect(normalizeWebMessage({ ...raw, ...change }, "local")).toBeUndefined();
  });

  it("receives only after ready, shows QR state, and closes the browser", async () => {
    const h = harness();
    await h.bridge.start(h.receive);
    h.events.emit("message", raw);
    h.events.emit("qr", "secret-qr");
    expect(h.bridge.status().state).toBe("qr_required");
    expect(h.onQr).toHaveBeenCalledWith("secret-qr");
    h.events.emit("ready");
    h.events.emit("message", raw);
    await h.bridge.stop();
    expect(h.receive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "hello" }));
    expect(h.client.destroy).toHaveBeenCalledOnce();
  });

  it("returns retriable offline status without touching WhatsApp", async () => {
    const h = harness();
    await h.bridge.start(h.receive);
    expect(await h.bridge.sendText(raw.from, "hi")).toMatchObject({ sent: false, retryable: true, code: "whatsapp_web_disconnected" });
    expect(h.client.sendMessage).not.toHaveBeenCalled();
    await h.bridge.stop();
  });

  it("sends formatted replies and holds ambiguous errors", async () => {
    const h = harness();
    await h.bridge.start(h.receive);
    h.events.emit("ready");
    expect(await h.bridge.sendText(raw.from, "**hello**")).toMatchObject({ sent: true, messageIds: ["out-1"] });
    expect(h.client.sendMessage).toHaveBeenCalledWith(raw.from, "*hello*");
    vi.mocked(h.client.sendMessage).mockRejectedValueOnce(new Error("browser disconnected"));
    expect(await h.bridge.sendText(raw.from, "second")).toMatchObject({ sent: false, code: "network_error", retryable: false });
    await h.bridge.stop();
  });

  it("reports inbound storage failures", async () => {
    const h = harness();
    h.receive.mockRejectedValueOnce(new Error("db down"));
    await h.bridge.start(h.receive);
    h.events.emit("ready");
    h.events.emit("message", raw);
    await h.bridge.stop();
    expect(h.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "db down" }));
  });
});

describe("WhatsApp Web MsgKey compatibility", () => {
  it("restores library lookups and leaves existing serialization unchanged", () => {
    class CurrentKey { toString(): string { return "false_123@lid_native"; } }
    installWhatsAppWebMessageKeyCompatibility(() => CurrentKey);
    expect((new CurrentKey() as CurrentKey & { _serialized: string })._serialized).toBe("false_123@lid_native");
    installWhatsAppWebMessageKeyCompatibility(() => CurrentKey);
    class LegacyKey { get _serialized(): string { return "legacy"; } toString(): string { return "different"; } }
    installWhatsAppWebMessageKeyCompatibility(() => LegacyKey);
    expect(new LegacyKey()._serialized).toBe("legacy");
  });

  it("rejects a key without canonical serialization", () => {
    class InvalidKey {}
    expect(() => installWhatsAppWebMessageKeyCompatibility(() => InvalidKey)).toThrow("canonical toString");
    expect("_serialized" in InvalidKey.prototype).toBe(false);
  });

  it("reports compatibility failure and keeps sending disabled", async () => {
    const h = harness();
    const cause = new Error("Web build is incompatible");
    h.client.prepareMessaging = vi.fn().mockRejectedValue(cause);
    await h.bridge.start(h.receive);
    h.events.emit("ready");
    await vi.waitFor(() => expect(h.bridge.status()).toMatchObject({ state: "failed", error: cause.message }));
    h.events.emit("message", raw);
    expect(await h.bridge.sendText(raw.from, "hello")).toMatchObject({ sent: false });
    expect(h.client.sendMessage).not.toHaveBeenCalled();
    expect(h.receive).not.toHaveBeenCalled();
    expect(h.onError).toHaveBeenCalledWith(cause);
    await h.bridge.stop();
  });

  it("waits for browser compatibility before accepting inbound messages", async () => {
    const h = harness();
    let ready!: () => void;
    h.client.prepareMessaging = () => new Promise<void>((resolve) => { ready = resolve; });
    await h.bridge.start(h.receive);
    h.events.emit("ready");
    expect(h.bridge.status().state).toBe("initializing");
    h.events.emit("message", raw);
    ready();
    await Promise.resolve();
    expect(h.bridge.status().state).toBe("connected");
    h.events.emit("message", raw);
    await h.bridge.stop();
    expect(h.receive).toHaveBeenCalledTimes(1);
  });
});
