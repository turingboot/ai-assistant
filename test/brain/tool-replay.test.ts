import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createPostgresTestDatabase } from "../helpers/postgres.js";
import { createFauxBrainModel } from "../helpers/fauxModel.js";
import type { Database } from "../../src/db/database.js";
import { createBrainSession } from "../../src/brain/agent.js";
import { createCustomerTools } from "../../src/brain/tools/index.js";
import { createCustomerRuntimeExtension } from "../../src/brain/pi/customerRuntimeExtension.js";
import { upsertProduct } from "../../src/domain/postgres/products.js";
import { getConversationAgentState } from "../../src/domain/postgres/conversationAgentState.js";
import {
  getCompletedConversationHistory,
  recordInbound,
  recordOutbound,
  recordToolCall,
} from "../../src/domain/postgres/conversations.js";

let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase();
  db = fixture.db;
  dispose = fixture.dispose;
});
afterEach(async () => { await dispose(); });

async function seedTurn(waId: string): Promise<void> {
  await recordInbound(db, { waId, wamid: `w-${waId}-1`, text: "Retatrutide 10mg 有货吗?", ts: Date.now() });
  await recordToolCall(db, {
    waId,
    toolCallId: "call_1",
    toolName: "get_product_details",
    arguments: { product_code: "RT10" },
    result: "Code: RT10\nName: Retatrutide\nSpecification: 10mg*10vials",
    isError: false,
  });
  await recordOutbound(db, { waId, text: "有的，RT10 是 10mg 规格。" });
}

describe("tool lifecycle and durable customer state", () => {
  it("keeps historical tool output audit-only", async () => {
    const waId = "8613800000010";
    await seedTurn(waId);

    const history = await getCompletedConversationHistory(db, waId);
    expect(history.map((entry) => entry.kind)).toEqual(["message", "message"]);
    expect(JSON.stringify(history)).not.toContain("10mg*10vials");
  });

  it("does not inject stale tool-call pairs into a rebuilt Pi session", async () => {
    const waId = "8613800000011";
    await seedTurn(waId);
    const faux = createFauxBrainModel();

    const brain = await createBrainSession({
      waId,
      model: faux.model,
      modelRuntime: faux.modelRuntime,
      systemPrompt: "S",
      tools: [],
      initialHistory: await getCompletedConversationHistory(db, waId),
    });

    const messages = brain.session.messages as unknown as Array<Record<string, unknown>>;
    const call = messages.find((m) => Array.isArray(m.content)
      && (m.content as Array<{ type?: string }>).some((b) => b.type === "toolCall"));
    const result = messages.find((m) => m.role === "toolResult");

    expect(call).toBeUndefined();
    expect(result).toBeUndefined();
    expect(JSON.stringify(brain.session.messages)).not.toContain("10mg*10vials");
    brain.dispose();
  });

  it("does not let tool rows consume the prose window", async () => {
    const waId = "8613800000012";
    await recordInbound(db, { waId, wamid: `w-${waId}-a`, text: "问题一", ts: Date.now() });
    for (let i = 0; i < 15; i++) {
      await recordToolCall(db, {
        waId, toolCallId: `c${i}`, toolName: "search_products",
        arguments: { query: `q${i}` }, result: `result ${i}`, isError: false,
      });
    }
    await recordOutbound(db, { waId, text: "回复一" });

    const history = await getCompletedConversationHistory(db, waId, 4);
    const prose = history.filter((entry) => entry.kind === "message");
    // Both prose messages survive even though 15 tool rows sit between them.
    expect(prose).toHaveLength(2);
  });

  it("audits Pi tool-result events but neither persists exploratory details nor load_skill", async () => {
    const waId = "8613800000014";
    await upsertProduct(db, { code: "SKU-R", name: "回放测试品", spec: "500ml", priceRules: [] });
    await recordInbound(db, { waId, wamid: `w-${waId}-state`, text: "帮我查一下 SKU-R", ts: Date.now() });
    const tools = createCustomerTools({ db, waId });
    const faux = createFauxBrainModel();
    faux.setScript([
      faux.toolCall("get_product_details", { product_code: "SKU-R" }),
      faux.toolCall("load_skill", { name: "pricing" }),
      faux.text("已确认产品信息。"),
    ]);
    const brain = await createBrainSession({
      waId,
      model: faux.model,
      modelRuntime: faux.modelRuntime,
      systemPrompt: "S",
      tools,
      extensionFactories: [createCustomerRuntimeExtension({ db, waId })],
    });

    await brain.session.prompt("帮我查一下 SKU-R");

    const rows = (await db.query<{ tool_name: string; tool_call_id: string; text: string }>(
      "SELECT tool_name, tool_call_id, text FROM messages WHERE wa_id = $1 AND direction = 'tool' ORDER BY id",
      [waId],
    )).rows;
    expect(rows.map((row) => row.tool_name)).toEqual(["get_product_details"]);
    expect(rows[0]!.tool_call_id).toBeTruthy();
    expect(rows[0]!.text).toContain("SKU-R");
    await expect(getConversationAgentState(db, waId)).resolves.toEqual({ schemaVersion: 2 });
    brain.dispose();
  });

  it("reduces authoritative tool evidence only when the complete agent run ends", async () => {
    const waId = "8613800000014-quote";
    await upsertProduct(db, { code: "SKU-Q", name: "报价测试品", spec: "250ml", priceRules: [] });
    await recordInbound(db, { waId, wamid: `w-${waId}-state`, text: "SKU-Q 25个", ts: Date.now() });
    const faux = createFauxBrainModel();
    faux.setScript([
      faux.toolCall("get_quote", { product_code: "SKU-Q", quantity: 25 }),
      faux.text("当前没有可用报价。"),
    ]);
    const states: Array<{ event: string; state: unknown }> = [];
    const brain = await createBrainSession({
      waId,
      model: faux.model,
      modelRuntime: faux.modelRuntime,
      systemPrompt: "S",
      tools: createCustomerTools({ db, waId }),
      extensionFactories: [createCustomerRuntimeExtension({
        db,
        waId,
        observer: {
          onToolResult: async () => {
            states.push({ event: "tool_result", state: await getConversationAgentState(db, waId) });
          },
          onAgentEnd: async () => {
            states.push({ event: "agent_end", state: await getConversationAgentState(db, waId) });
          },
        },
      })],
    });

    await brain.session.prompt("SKU-Q 25个");

    expect(states).toEqual([
      { event: "tool_result", state: { schemaVersion: 2 } },
      {
        event: "agent_end",
        state: {
          schemaVersion: 2,
          focus: {
            product: { code: "SKU-Q", name: "报价测试品", specification: "250ml" },
            quote: { quantity: 25 },
            updatedAt: expect.any(Number),
          },
        },
      },
    ]);
    brain.dispose();
  });

  it("records failed tools through the same Pi lifecycle event", async () => {
    const waId = "8613800000015";
    const faux = createFauxBrainModel();
    faux.setScript([
      faux.toolCall("unstable_lookup", { query: "SKU-X" }),
      faux.text("暂时没查到，我再帮您确认需要的信息。"),
    ]);
    const unstableLookup = defineTool({
      name: "unstable_lookup",
      label: "Unstable lookup",
      description: "Test-only failing lookup.",
      parameters: Type.Object({ query: Type.String() }),
      execute: async () => {
        throw new Error("backend unavailable");
      },
    });
    const observed: Array<{ toolName: string; isError: boolean }> = [];
    const brain = await createBrainSession({
      waId,
      model: faux.model,
      modelRuntime: faux.modelRuntime,
      systemPrompt: "S",
      tools: [unstableLookup],
      extensionFactories: [createCustomerRuntimeExtension({
        db,
        waId,
        observer: { onToolResult: (event) => { observed.push(event); } },
      })],
    });

    await brain.session.prompt("查 SKU-X");

    const row = (await db.query<{ tool_name: string; tool_is_error: boolean; text: string }>(
      "SELECT tool_name, tool_is_error, text FROM messages WHERE wa_id = $1 AND direction = 'tool'",
      [waId],
    )).rows[0];
    expect(row).toMatchObject({ tool_name: "unstable_lookup", tool_is_error: true });
    expect(row!.text).toContain("backend unavailable");
    expect(observed).toMatchObject([{ toolName: "unstable_lookup", isError: true }]);
    brain.dispose();
  });

  it("retains a full oversized result for audit without restoring it to context", async () => {
    const waId = "8613800000013";
    await recordInbound(db, { waId, wamid: `w-${waId}-b`, text: "查资料", ts: Date.now() });
    await recordToolCall(db, {
      waId, toolCallId: "big", toolName: "retrieve_knowledge",
      arguments: { query: "policy" }, result: "x".repeat(12_000), isError: false,
    });
    await recordOutbound(db, { waId, text: "好的" });

    const history = await getCompletedConversationHistory(db, waId);
    expect(history).toHaveLength(2);
    expect(JSON.stringify(history)).not.toContain("x".repeat(100));
    const audit = (await db.query<{ text: string }>(
      "SELECT text FROM messages WHERE wa_id = $1 AND direction = 'tool'",
      [waId],
    )).rows[0];
    expect(audit!.text).toHaveLength(12_000);
  });
});
