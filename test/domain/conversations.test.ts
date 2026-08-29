import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import {
  getCompletedConversationHistory,
  getConversationAddress,
  clearConversationHistory,
  listPendingInboundMessages,
  markInboundProcessed,
  recordInbound,
  recordOutbound,
} from "../../src/domain/postgres/conversations.js";

let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase();
  db = fixture.db;
  dispose = fixture.dispose;
});
afterEach(async () => { await dispose(); });

describe("getCompletedConversationHistory", () => {
  it("ends at the last outbound so the current inbound is not injected twice", async () => {
    const waId = "history-boundary";
    await recordInbound(db, { waId, wamid: "in-1", text: "Show Retatrutide options", ts: Date.now() - 2_000 });
    await recordOutbound(db, { waId, text: "RT10 and RT12 are available." });
    await recordInbound(db, { waId, wamid: "in-current", text: "The first one please", ts: Date.now() });

    await expect(getCompletedConversationHistory(db, waId)).resolves.toEqual([
      expect.objectContaining({ direction: "in", text: "Show Retatrutide options" }),
      expect.objectContaining({ direction: "out", text: "RT10 and RT12 are available." }),
    ]);
  });

  it("does not return an incomplete conversation with no successful outbound", async () => {
    await recordInbound(db, { waId: "history-empty", wamid: "in-only", text: "Hello", ts: Date.now() });
    await expect(getCompletedConversationHistory(db, "history-empty")).resolves.toEqual([]);
  });

  it("clears only the selected customer's model-visible history", async () => {
    await recordInbound(db, { waId: "reset-a", wamid: "reset-a-in", text: "old A", ts: Date.now() - 2_000 });
    await recordOutbound(db, { waId: "reset-a", text: "old A reply" });
    await recordInbound(db, { waId: "reset-b", wamid: "reset-b-in", text: "keep B", ts: Date.now() - 2_000 });
    await recordOutbound(db, { waId: "reset-b", text: "keep B reply" });

    await expect(clearConversationHistory(db, "reset-a")).resolves.toBe(2);
    await expect(getCompletedConversationHistory(db, "reset-a")).resolves.toEqual([]);
    await expect(getCompletedConversationHistory(db, "reset-b")).resolves.toHaveLength(2);
  });
});

describe("channel-aware persistence", () => {
  it("stores an Evolution address and deduplicates by the cross-channel key", async () => {
    const input = {
      waId: "evolution:qr-one:8613800001111@s.whatsapp.net",
      wamid: "provider-message-1",
      idempotencyKey: "evolution:qr-one:provider-message-1",
      channel: "evolution" as const,
      accountId: "qr-one",
      externalUserId: "8613800001111@s.whatsapp.net",
      displayPhone: "8613800001111",
      text: "hello",
      ts: Date.now(),
    };
    await expect(recordInbound(db, input)).resolves.toBe(true);
    await expect(recordInbound(db, input)).resolves.toBe(false);
    await expect(getConversationAddress(db, input.waId)).resolves.toEqual({
      channel: "evolution",
      accountId: "qr-one",
      externalUserId: "8613800001111@s.whatsapp.net",
      displayPhone: "8613800001111",
    });
    const count = await db.query<{ count: string }>(
      "SELECT COUNT(*) AS count FROM messages WHERE wa_id = $1",
      [input.waId],
    );
    expect(Number(count.rows[0]?.count)).toBe(1);
  });

  it("keeps inbound messages pending until their dispatcher turn is acknowledged", async () => {
    const input = {
      waId: "evolution:qr-one:8613800004444@s.whatsapp.net",
      wamid: "provider-message-pending",
      idempotencyKey: "evolution:qr-one:provider-message-pending",
      channel: "evolution" as const,
      accountId: "qr-one",
      externalUserId: "8613800004444@s.whatsapp.net",
      text: "recover this",
      ts: Date.now(),
    };
    await recordInbound(db, input);

    await expect(listPendingInboundMessages(db)).resolves.toEqual([{
      waId: input.waId,
      text: input.text,
      idempotencyKey: input.idempotencyKey,
    }]);
    await expect(markInboundProcessed(db, [input.idempotencyKey])).resolves.toBe(1);
    await expect(listPendingInboundMessages(db)).resolves.toEqual([]);
    await expect(markInboundProcessed(db, [input.idempotencyKey])).resolves.toBe(0);
  });
});
