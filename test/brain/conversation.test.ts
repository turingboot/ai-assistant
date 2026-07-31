/**
 * T5:大脑 + 真工具 + 真提示的整链路(仍用 faux 模型,确定性、零花费)。
 *
 * 这里验证的是**接线**:模型调工具 → 工具查库 → 结果回到模型 → 生成答复。
 * 话术质量(会不会真的拒绝议价)需要真模型,归 T10 对抗测试。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import { upsertProduct } from "../../src/domain/postgres/products.js";
import { listEscalations } from "../../src/domain/postgres/escalations.js";
import { createBrainSession } from "../../src/brain/agent.js";
import { createCustomerTools } from "../../src/brain/tools/index.js";
import { buildSystemPrompt } from "../../src/brain/prompt.js";
import { createFauxBrainModel } from "../helpers/fauxModel.js";

let db: Database;
let dispose: () => Promise<void>;
let appDb: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase(); db = fixture.db; dispose = fixture.dispose;
  appDb = db;
  upsertProduct(db, {
    code: "SKU-001",
    name: "陶瓷马克杯",
    description: "白色亚光釉",
    spec: "350ml",
    imageUrl: null,
    priceRules: [
      { minQty: 1, maxQty: 99, unitPriceMinor: 1200, currency: "CNY", moq: 10 },
      { minQty: 100, maxQty: null, unitPriceMinor: 900, currency: "CNY", moq: 10 },
    ],
  });
});
afterEach(async () => { await dispose(); });

const systemPrompt = buildSystemPrompt({
  shopName: "测试商城",
});

async function brainFor(waId: string, faux: ReturnType<typeof createFauxBrainModel>) {
  return createBrainSession({
    waId,
    model: faux.model,
    modelRuntime: faux.modelRuntime,
    systemPrompt,
    tools: createCustomerTools({ db: appDb, waId }),
  });
}

describe("询价整链路", () => {
  it("模型调 get_quote 后,规则价进入对话历史供其转述", async () => {
    const faux = createFauxBrainModel();
    faux.setScript([
      faux.toolCall("get_quote", { product_code: "SKU-001", quantity: 150 }),
      faux.text("150 件的话是 9 元一个,一共 1350 元。"),
    ]);

    const brain = await brainFor("8613800002222", faux);
    await brain.session.prompt("马克杯 150 个多少钱");

    const history = JSON.stringify(brain.session.agent.state.messages);
    // 工具返回的规则价出现在历史里(模型据此转述)
    expect(history).toContain("9.00");
    expect(history).toContain("1350.00");
    brain.dispose();
  });

  it("规则外数量:工具明确回「无法报价」,模型据此不给价", async () => {
    upsertProduct(db, {
      code: "SKU-GAP",
      name: "空隙商品",
      priceRules: [{ minQty: 1, maxQty: 10, unitPriceMinor: 500, currency: "CNY", moq: null }],
    });

    const faux = createFauxBrainModel();
    faux.setScript([
      faux.toolCall("get_quote", { product_code: "SKU-GAP", quantity: 500 }),
      faux.text("这个数量我需要请同事确认后回复您。"),
    ]);

    const brain = await brainFor("8613800003333", faux);
    await brain.session.prompt("空隙商品 500 个什么价");

    expect(JSON.stringify(brain.session.agent.state.messages)).toContain("cannot quote");
    brain.dispose();
  });
});

describe("系统提示接入", () => {
  it("会话的系统提示含价格铁律、skill catalog,且不含 pi 编码助手内容", async () => {
    const faux = createFauxBrainModel();
    const brain = await brainFor("8613800004444", faux);

    const prompt = brain.session.agent.state.systemPrompt;
    expect(prompt).toMatch(/no pricing authority|get_quote/i);
    expect(prompt).toContain("Available skills");
    expect(prompt).toContain("pricing");
    expect(prompt).toContain("load_skill");
    expect(prompt.toLowerCase()).not.toContain("coding agent");
    brain.dispose();
  });

  it("受限业务工具全部挂上(含 load_skill),且无内建工具", async () => {
    const faux = createFauxBrainModel();
    const brain = await brainFor("8613800005555", faux);

    expect(brain.session.agent.state.tools.map((t) => t.name).sort()).toEqual([
      "escalate_to_human",
      "get_product_details",
      "get_quote",
      "load_skill",
      "lookup_verified_fact",
      "retrieve_knowledge",
      "search_products",
    ]);
    brain.dispose();
  });

  it("模型可 load_skill 后再 get_quote", async () => {
    const faux = createFauxBrainModel();
    faux.setScript([
      faux.toolCall("load_skill", { name: "pricing" }),
      faux.toolCall("get_quote", { product_code: "SKU-001", quantity: 150 }),
      faux.text("150 units: 9 CNY each, 1350 total."),
    ]);
    const brain = await brainFor("8613800005556", faux);
    await brain.session.prompt("mug 150 price");
    const history = JSON.stringify(brain.session.agent.state.messages);
    expect(history).toContain("get_quote");
    expect(history).toContain("9.00");
    brain.dispose();
  });
});

describe("转人工整链路", () => {
  it("模型调 escalate_to_human 后工单落库,归属正确客户", async () => {
    const faux = createFauxBrainModel();
    faux.setScript([
      faux.toolCall("escalate_to_human", { reason: "客户坚持要批发价" }),
      faux.text("这个我帮您转给同事,稍后联系您。"),
    ]);

    const brain = await brainFor("8613800006666", faux);
    await brain.session.prompt("能不能给个批发价");

    const rows = listEscalations(db, "pending");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ waId: "8613800006666", reason: "客户坚持要批发价" });
    brain.dispose();
  });
});

describe("两客户并发询价(AC9 全链路)", () => {
  it("各自的报价与历史互不串扰", async () => {
    const fauxA = createFauxBrainModel();
    fauxA.setScript([
      fauxA.toolCall("get_quote", { product_code: "SKU-001", quantity: 50 }),
      fauxA.text("50 个是 12 元一个。"),
    ]);
    const fauxB = createFauxBrainModel();
    fauxB.setScript([
      fauxB.toolCall("get_quote", { product_code: "SKU-001", quantity: 200 }),
      fauxB.text("200 个是 9 元一个。"),
    ]);

    const brainA = await brainFor("86138AAAA", fauxA);
    const brainB = await brainFor("86138BBBB", fauxB);

    await Promise.all([
      brainA.session.prompt("客户甲:我要 50 个"),
      brainB.session.prompt("客户乙:我要 200 个"),
    ]);

    const histA = JSON.stringify(brainA.session.agent.state.messages);
    const histB = JSON.stringify(brainB.session.agent.state.messages);

    expect(histA).toContain("12.00");
    expect(histA).not.toContain("客户乙");
    expect(histB).toContain("9.00");
    expect(histB).not.toContain("客户甲");

    brainA.dispose();
    brainB.dispose();
  });
});
