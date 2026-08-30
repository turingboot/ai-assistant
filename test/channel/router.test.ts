import { describe, expect, it, vi } from "vitest";
import type { Database } from "../../src/db/database.js";
import type { EvolutionClient } from "../../src/channel/evolution.js";
import { createChannelRouter } from "../../src/channel/router.js";
import type { Sender } from "../../src/channel/sender.js";

function dbFor(
  row: Record<string, unknown> | undefined,
  options: { lastInboundAt?: number; automationState?: string } = {},
): Database {
  return {
    query: vi.fn(async (sql: string) => {
      if (sql.includes("last_inbound_at")) {
        return { rows: [{ last_inbound_at: String(options.lastInboundAt ?? Date.now()) }], rowCount: 1 };
      }
      if (sql.includes("automation_state")) {
        return { rows: [{ automation_state: options.automationState ?? "active" }], rowCount: 1 };
      }
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }),
    close: vi.fn(),
    withTransaction: vi.fn(),
  } as unknown as Database;
}

function harness(
  row: Record<string, unknown> | undefined,
  options: { lastInboundAt?: number; automationState?: string } = {},
) {
  const meta: Sender = {
    sendText: vi.fn().mockResolvedValue({ sent: true, messageIds: ["meta-out"] }),
    sendTyping: vi.fn().mockResolvedValue(undefined),
  };
  const evolution: EvolutionClient = {
    instance: "qr-one",
    sendText: vi.fn().mockResolvedValue({ sent: true, messageIds: ["evo-out"] }),
    connectionStatus: vi.fn().mockResolvedValue({ state: "open" }),
  };
  return { meta, evolution, router: createChannelRouter({ db: dbFor(row, options), meta, evolution }) };
}

describe("ChannelRouter", () => {
  it("keeps legacy and Meta conversations on Graph sender", async () => {
    const h = harness({
      channel: "meta",
      account_id: "pnid",
      external_user_id: "8613800001111",
      display_phone: "8613800001111",
    });
    await expect(h.router.sendText("8613800001111", "hello")).resolves.toMatchObject({ messageIds: ["meta-out"] });
    expect(h.meta.sendText).toHaveBeenCalledWith("8613800001111", "hello");
    expect(h.evolution.sendText).not.toHaveBeenCalled();
  });

  it("routes QR conversations to their configured Evolution instance", async () => {
    const h = harness({
      channel: "evolution",
      account_id: "qr-one",
      external_user_id: "8613800002222@s.whatsapp.net",
      display_phone: "8613800002222",
    });
    await expect(h.router.sendText("evolution:qr-one:8613800002222@s.whatsapp.net", "hello")).resolves.toMatchObject({ messageIds: ["evo-out"] });
    expect(h.evolution.sendText).toHaveBeenCalledWith("8613800002222@s.whatsapp.net", "hello");
    expect(h.meta.sendText).not.toHaveBeenCalled();
  });

  it("does not silently send through the wrong Evolution account", async () => {
    const h = harness({
      channel: "evolution",
      account_id: "another-instance",
      external_user_id: "8613800003333@s.whatsapp.net",
      display_phone: null,
    });
    await expect(h.router.sendText("evolution:another-instance:user", "hello")).resolves.toMatchObject({
      sent: false,
      reason: expect.stringContaining("未配置"),
    });
    expect(h.evolution.sendText).not.toHaveBeenCalled();
  });

  it("applies the customer-service window to Evolution too", async () => {
    const h = harness({
      channel: "evolution",
      account_id: "qr-one",
      external_user_id: "8613800002222@s.whatsapp.net",
      display_phone: "8613800002222",
    }, { lastInboundAt: Date.now() - 24 * 60 * 60 * 1_000 });
    await expect(h.router.sendText("evolution:qr-one:user", "late")).resolves.toMatchObject({
      sent: false,
      code: "customer_window_closed",
    });
    expect(h.evolution.sendText).not.toHaveBeenCalled();
  });

  it("blocks ordinary sends after opt-out but permits the one control acknowledgement", async () => {
    const h = harness({
      channel: "evolution",
      account_id: "qr-one",
      external_user_id: "8613800002222@s.whatsapp.net",
      display_phone: "8613800002222",
    }, { automationState: "opted_out" });
    await expect(h.router.sendText("evolution:qr-one:user", "ordinary")).resolves.toMatchObject({
      sent: false,
      code: "automation_opted_out",
    });
    await expect(h.router.sendText("evolution:qr-one:user", "stopped", {
      bypassAutomationState: true,
    })).resolves.toMatchObject({ sent: true });
  });
});
