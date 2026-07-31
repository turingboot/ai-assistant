import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import {
  getCompletedConversationHistory,
  clearConversationHistory,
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
