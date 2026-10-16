import { describe, expect, it, vi } from "vitest";
import type { Database } from "../../src/db/database.js";
import { createChannelRouter } from "../../src/channel/router.js";
import type { WhatsAppWebBridge } from "../../src/channel/whatsappWeb.js";

function harness(accountId = "local", automation = "active", last = Date.now()) {
  const db = {
    query: vi.fn(async (sql: string) => ({ rows: sql.includes("SELECT channel")
      ? [{ channel: "whatsapp-web", account_id: accountId, external_user_id: "123456@lid", display_phone: null }]
      : sql.includes("last_inbound_at") ? [{ last_inbound_at: last }]
      : [{ automation_state: automation }], rowCount: 1 })),
  } as unknown as Database;
  const web = { accountId: "local", sendText: vi.fn(async () => ({ sent: true })), sendTyping: vi.fn(async () => {}) } as unknown as WhatsAppWebBridge;
  const meta = { sendText: vi.fn(async () => ({ sent: true })), sendTyping: vi.fn(async () => {}) };
  return { web, meta, router: createChannelRouter({ db, meta, whatsappWeb: web }) };
}

describe("WhatsApp Web routing", () => {
  it("uses the native address for text and typing", async () => {
    const h = harness();
    expect(await h.router.sendText("whatsapp-web:local:123456@lid", "hello")).toMatchObject({ sent: true });
    await h.router.sendTyping("whatsapp-web:local:123456@lid");
    expect(h.web.sendText).toHaveBeenCalledWith("123456@lid", "hello");
    expect(h.web.sendTyping).toHaveBeenCalledWith("123456@lid");
    expect(h.meta.sendText).not.toHaveBeenCalled();
  });
  it("rejects a different account", async () => {
    const h = harness("other");
    expect(await h.router.sendText("key", "hello")).toMatchObject({ sent: false, code: "whatsapp_web_unconfigured" });
    expect(h.web.sendText).not.toHaveBeenCalled();
  });
  it("preserves opt-out and service window safeguards", async () => {
    expect(await harness("local", "opted_out").router.sendText("key", "hello")).toMatchObject({ code: "automation_opted_out" });
    expect(await harness("local", "active", 1).router.sendText("key", "hello")).toMatchObject({ code: "customer_window_closed" });
  });
});
