import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import {
  formatConversationAgentState,
  normalizeConversationAgentState,
} from "../../src/domain/conversationAgentState.js";
import {
  getConversationAgentState,
  mergeConversationAgentState,
} from "../../src/domain/postgres/conversationAgentState.js";
import {
  clearConversationHistory,
  recordInbound,
} from "../../src/domain/postgres/conversations.js";

let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase();
  db = fixture.db;
  dispose = fixture.dispose;
});
afterEach(async () => { await dispose(); });

describe("durable conversation agent state", () => {
  it("merges settled selections and clears them with conversation history", async () => {
    const waId = "agent-state-one";
    await recordInbound(db, { waId, wamid: "agent-state-in", text: "RT10 100 units", ts: Date.now() });
    await mergeConversationAgentState(db, waId, {
      selectedProduct: { code: "RT10", name: "Retatrutide", specification: "10mg" },
    });
    await mergeConversationAgentState(db, waId, { quantity: 100, batchNo: "B-24" });

    await expect(getConversationAgentState(db, waId)).resolves.toMatchObject({
      schemaVersion: 1,
      selectedProduct: { code: "RT10", name: "Retatrutide", specification: "10mg" },
      quantity: 100,
      batchNo: "B-24",
    });

    await clearConversationHistory(db, waId);
    await expect(getConversationAgentState(db, waId)).resolves.toEqual({ schemaVersion: 1 });
  });

  it("rejects unknown schema versions and never formats live business facts", () => {
    expect(normalizeConversationAgentState({ schemaVersion: 999, quantity: 50 }))
      .toEqual({ schemaVersion: 1 });
    const prompt = formatConversationAgentState({
      schemaVersion: 1,
      selectedProduct: { code: "RT10", specification: "10mg" },
      quantity: 50,
    });
    expect(prompt).toContain("Selected product code: RT10");
    expect(prompt).toContain("Confirmed quantity: 50");
    expect(prompt).toContain("does not prove current price");
  });
});
