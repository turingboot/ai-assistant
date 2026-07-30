import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../helpers/postgres.js";
import { createFauxBrainModel } from "../helpers/fauxModel.js";
import type { Database } from "../../src/db/database.js";
import { createBrainSession } from "../../src/brain/agent.js";
import { createCustomerTools } from "../../src/brain/tools/index.js";
import { upsertProduct } from "../../src/domain/postgres/products.js";
import {
  CONTEXT_TOOL_RESULT_CHARACTER_LIMIT,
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

describe("tool call replay", () => {
  it("restores tool calls interleaved with prose, in transcript order", async () => {
    const waId = "8613800000010";
    await seedTurn(waId);

    const history = await getCompletedConversationHistory(db, waId);
    expect(history.map((entry) => entry.kind)).toEqual(["message", "tool", "message"]);
    const tool = history[1]!;
    if (tool.kind !== "tool") throw new Error("expected a tool entry");
    expect(tool.toolName).toBe("get_product_details");
    expect(tool.toolCallId).toBe("call_1");
    expect(tool.arguments).toEqual({ product_code: "RT10" });
    expect(tool.result).toContain("10mg*10vials");
  });

  it("replays the call and its result as a valid pair the model can see", async () => {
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

    const messages = brain.session.agent.state.messages as unknown as Array<Record<string, unknown>>;
    const call = messages.find((m) => Array.isArray(m.content)
      && (m.content as Array<{ type?: string }>).some((b) => b.type === "toolCall"));
    const result = messages.find((m) => m.role === "toolResult");

    expect(call).toBeDefined();
    expect(result).toBeDefined();
    // A result without its call is rejected by the provider, so the ids must match.
    expect(result!.toolCallId).toBe("call_1");
    const callBlock = (call!.content as Array<{ type: string; id?: string }>).find((b) => b.type === "toolCall");
    expect(callBlock!.id).toBe("call_1");
    expect(JSON.stringify(brain.session.agent.state.messages)).toContain("10mg*10vials");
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

  it("records a real tool call through createCustomerTools, but not load_skill", async () => {
    const waId = "8613800000014";
    await upsertProduct(db, { code: "SKU-R", name: "回放测试品", spec: "500ml", priceRules: [] });
    const tools = createCustomerTools({ db, waId });

    const details = tools.find((tool) => tool.name === "get_product_details")!;
    await details.execute("call_details", { product_code: "SKU-R" } as never, undefined, undefined, undefined as never);
    const skill = tools.find((tool) => tool.name === "load_skill")!;
    await skill.execute("call_skill", { name: "pricing" } as never, undefined, undefined, undefined as never);

    const rows = (await db.query<{ tool_name: string; tool_call_id: string; text: string }>(
      "SELECT tool_name, tool_call_id, text FROM messages WHERE wa_id = $1 AND direction = 'tool' ORDER BY id",
      [waId],
    )).rows;
    expect(rows.map((row) => row.tool_name)).toEqual(["get_product_details"]);
    expect(rows[0]!.tool_call_id).toBe("call_details");
    expect(rows[0]!.text).toContain("SKU-R");
  });

  it("truncates an oversized tool result instead of dropping the pair", async () => {
    const waId = "8613800000013";
    await recordInbound(db, { waId, wamid: `w-${waId}-b`, text: "查资料", ts: Date.now() });
    await recordToolCall(db, {
      waId, toolCallId: "big", toolName: "retrieve_knowledge",
      arguments: { query: "policy" }, result: "x".repeat(CONTEXT_TOOL_RESULT_CHARACTER_LIMIT * 3), isError: false,
    });
    await recordOutbound(db, { waId, text: "好的" });

    const history = await getCompletedConversationHistory(db, waId);
    const tool = history.find((entry) => entry.kind === "tool");
    if (tool?.kind !== "tool") throw new Error("expected a tool entry");
    expect(Array.from(tool.result).length).toBeLessThanOrEqual(CONTEXT_TOOL_RESULT_CHARACTER_LIMIT + 20);
    expect(tool.result).toContain("[truncated]");
  });
});
