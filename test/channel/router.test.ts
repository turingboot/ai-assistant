import { describe, expect, it, vi } from "vitest";
import type { Database } from "../../src/db/database.js";
import type { EvolutionClient } from "../../src/channel/evolution.js";
import { createChannelRouter } from "../../src/channel/router.js";
import type { Sender } from "../../src/channel/sender.js";

function dbFor(row: Record<string, unknown> | undefined): Database {
  return {
    query: vi.fn().mockResolvedValue({ rows: row ? [row] : [], rowCount: row ? 1 : 0 }),
    close: vi.fn(),
    withTransaction: vi.fn(),
  } as unknown as Database;
}

function harness(row: Record<string, unknown> | undefined) {
  const meta: Sender = {
    sendText: vi.fn().mockResolvedValue({ sent: true, messageIds: ["meta-out"] }),
    sendTyping: vi.fn().mockResolvedValue(undefined),
  };
  const evolution: EvolutionClient = {
    instance: "qr-one",
    sendText: vi.fn().mockResolvedValue({ sent: true, messageIds: ["evo-out"] }),
    connectionStatus: vi.fn().mockResolvedValue({ state: "open" }),
  };
  return { meta, evolution, router: createChannelRouter({ db: dbFor(row), meta, evolution }) };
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
});

