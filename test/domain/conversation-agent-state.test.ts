import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import {
  formatConversationAgentState,
  normalizeConversationAgentState,
  reduceConversationAgentState,
  type ConversationAgentState,
  type SelectionEvidence,
} from "../../src/domain/conversationAgentState.js";
import {
  applyConversationSelectionEvidence,
  getConversationAgentState,
} from "../../src/domain/postgres/conversationAgentState.js";
import {
  clearConversationHistory,
  recordInbound,
} from "../../src/domain/postgres/conversations.js";
import { upsertProduct } from "../../src/domain/postgres/products.js";

let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase();
  db = fixture.db;
  dispose = fixture.dispose;
});
afterEach(async () => { await dispose(); });

const RETATRUTIDE = { code: "RT10", name: "Retatrutide", specification: "10mg" };
const SEMAX = { code: "SEMAX-30", name: "Semax", specification: "30mg" };

function stateWithRetatrutide(): ConversationAgentState {
  return {
    schemaVersion: 2,
    focus: {
      product: RETATRUTIDE,
      quote: { quantity: 100 },
      quality: { batchNo: "B-24" },
      updatedAt: 1000,
    },
  };
}

describe("conversation agent state reducer", () => {
  it("replaces the complete focus when the product changes", () => {
    const next = reduceConversationAgentState(stateWithRetatrutide(), [{
      product: SEMAX,
      scope: "quote",
      quantity: 20,
    }], 2000);

    expect(next).toEqual({
      schemaVersion: 2,
      focus: {
        product: SEMAX,
        quote: { quantity: 20 },
        updatedAt: 2000,
      },
    });
    expect(next.focus).not.toHaveProperty("quality");
  });

  it("merges same-product scopes without depending on tool completion order", () => {
    const current: ConversationAgentState = { schemaVersion: 2 };
    const evidence: SelectionEvidence[] = [
      { product: RETATRUTIDE, scope: "quote", quantity: 100 },
      { product: RETATRUTIDE, scope: "quality", batchNo: "B-24" },
    ];

    const forward = reduceConversationAgentState(current, evidence, 2000);
    const reverse = reduceConversationAgentState(current, [...evidence].reverse(), 2000);
    expect(forward).toEqual(reverse);
    expect(forward).toEqual({
      schemaVersion: 2,
      focus: {
        product: RETATRUTIDE,
        quote: { quantity: 100 },
        quality: { batchNo: "B-24" },
        updatedAt: 2000,
      },
    });
  });

  it("keeps the previous focus when one run contains multiple products", () => {
    const current = stateWithRetatrutide();
    const next = reduceConversationAgentState(current, [
      { product: RETATRUTIDE, scope: "product" },
      { product: SEMAX, scope: "quote", quantity: 20 },
    ], 2000);

    expect(next).toEqual(current);
  });

  it("does not guess between conflicting values in the same scope", () => {
    const current = stateWithRetatrutide();
    const next = reduceConversationAgentState(current, [
      { product: RETATRUTIDE, scope: "quote", quantity: 50 },
      { product: RETATRUTIDE, scope: "quote", quantity: 100 },
    ], 2000);

    expect(next).toEqual(current);
  });

  it("does not erase a known specification when later same-product evidence omits it", () => {
    const next = reduceConversationAgentState(stateWithRetatrutide(), [{
      product: { code: "RT10", name: "Retatrutide" },
      scope: "quality",
      batchNo: "B-25",
    }], 2000);

    expect(next.focus?.product).toEqual(RETATRUTIDE);
    expect(next.focus?.quality).toEqual({ batchNo: "B-25" });
  });
});

describe("durable conversation agent state", () => {
  it("serializes concurrent same-product updates and clears state with history", async () => {
    const waId = "agent-state-one";
    await recordInbound(db, { waId, wamid: "agent-state-in", text: "RT10 100 units", ts: Date.now() });

    await Promise.all([
      applyConversationSelectionEvidence(db, waId, [{
        product: RETATRUTIDE,
        scope: "quote",
        quantity: 100,
      }]),
      applyConversationSelectionEvidence(db, waId, [{
        product: RETATRUTIDE,
        scope: "quality",
        batchNo: "B-24",
      }]),
    ]);

    await expect(getConversationAgentState(db, waId)).resolves.toMatchObject({
      schemaVersion: 2,
      focus: {
        product: RETATRUTIDE,
        quote: { quantity: 100 },
        quality: { batchNo: "B-24" },
      },
    });

    await clearConversationHistory(db, waId);
    await expect(getConversationAgentState(db, waId)).resolves.toEqual({ schemaVersion: 2 });
  });

  it("migrates only catalog-backed v1 product identity and is idempotent", async () => {
    await upsertProduct(db, {
      code: "RT10",
      name: "Retatrutide canonical",
      spec: "10mg canonical",
      priceRules: [],
    });
    await recordInbound(db, {
      waId: "migrate-valid",
      wamid: "migrate-valid-in",
      text: "old state",
      ts: Date.now(),
    });
    await recordInbound(db, {
      waId: "migrate-invalid",
      wamid: "migrate-invalid-in",
      text: "old invalid state",
      ts: Date.now(),
    });
    await db.query(
      `UPDATE conversations
       SET agent_state = $1::jsonb, agent_state_updated_at = 4242
       WHERE wa_id = 'migrate-valid'`,
      [JSON.stringify({
        schemaVersion: 1,
        selectedProduct: { code: "RT10", name: "stale name", specification: "stale spec" },
        quantity: 999,
        batchNo: "wrong-batch",
      })],
    );
    await db.query(
      `UPDATE conversations
       SET agent_state = $1::jsonb, agent_state_updated_at = 4242
       WHERE wa_id = 'migrate-invalid'`,
      [JSON.stringify({
        schemaVersion: 1,
        selectedProduct: { code: "MISSING", name: "missing" },
        quantity: 1,
      })],
    );

    const migration = await readFile(resolve("db/migrations/017_agent_conversation_state_v2.sql"), "utf8");
    await db.query(migration);
    await db.query(migration);

    await expect(getConversationAgentState(db, "migrate-valid")).resolves.toEqual({
      schemaVersion: 2,
      focus: {
        product: {
          code: "RT10",
          name: "Retatrutide canonical",
          specification: "10mg canonical",
        },
        updatedAt: 4242,
      },
    });
    await expect(getConversationAgentState(db, "migrate-invalid")).resolves.toEqual({ schemaVersion: 2 });
  });

  it("rejects unknown schemas and labels restored data as focus, not live facts", () => {
    expect(normalizeConversationAgentState({ schemaVersion: 999, quantity: 50 }))
      .toEqual({ schemaVersion: 2 });
    const prompt = formatConversationAgentState({
      schemaVersion: 2,
      focus: {
        product: RETATRUTIDE,
        quote: { quantity: 50 },
        updatedAt: 2000,
      },
    });
    expect(prompt).toContain("Focused product code: RT10");
    expect(prompt).toContain("Last quote quantity for this product: 50");
    expect(prompt).toContain("not proof of current price");
  });
});
