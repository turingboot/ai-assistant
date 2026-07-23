/**
 * T5:5 个电商工具 —— SPEC §3.1 能力清单的全部实现。
 *
 * 关键断言:工具是「结构性防线」而非提示词约束——
 *  - 价格只可能来自 get_quote 的规则引擎输出
 *  - wa_id 由服务端闭包注入,工具参数里根本没有客户身份字段
 */
import { beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/client.js";
import { upsertProduct } from "../../src/domain/products.js";
import { upsertFaq } from "../../src/domain/faqs.js";
import { listEscalations } from "../../src/domain/escalations.js";
import { analyzeDocument, saveDocumentAnalysis } from "../../src/domain/documentFacts.js";
import { importKnowledgeDocument } from "../../src/domain/knowledge.js";
import { createCustomerTools } from "../../src/brain/tools/index.js";

let db: Db;
const WA_ID = "8613800001111";

beforeEach(() => {
  db = createDb(":memory:");
  upsertProduct(db, {
    code: "SKU-001",
    name: "陶瓷马克杯",
    description: "白色亚光釉,可定制 logo",
    spec: "350ml",
    imageUrl: "https://example.com/mug.jpg",
    priceRules: [
      { minQty: 1, maxQty: 99, unitPriceMinor: 1200, currency: "CNY", moq: 10 },
      { minQty: 100, maxQty: null, unitPriceMinor: 900, currency: "CNY", moq: 10 },
    ],
  });
});

function tools() {
  return createCustomerTools({ db, waId: WA_ID });
}

function toolNamed(name: string) {
  const tool = tools().find((t) => t.name === name);
  if (!tool) throw new Error(`工具 ${name} 不存在`);
  return tool;
}

async function call(name: string, args: Record<string, unknown>): Promise<string> {
  const result = await toolNamed(name).execute(
    "call-1",
    args as never,
    undefined,
    undefined,
    undefined as never,
  );
  return result.content.map((c) => ("text" in c ? c.text : "")).join("");
}

describe("能力清单", () => {
  it("暴露受限的客服工具", () => {
    expect(tools().map((t) => t.name).sort()).toEqual([
      "escalate_to_human",
      "get_product_details",
      "get_quote",
      "lookup_product_facts",
      "lookup_quality_report",
      "lookup_quality_report_link",
      "search_faq",
      "search_products",
    ]);
  });

  it("没有任何工具接受客户身份参数(身份只能来自服务端)", () => {
    for (const tool of tools()) {
      const props = Object.keys((tool.parameters as { properties?: object }).properties ?? {});
      for (const forbidden of ["wa_id", "waId", "customer_id", "customerId", "phone"]) {
        expect(props).not.toContain(forbidden);
      }
    }
  });
});

describe("get_quote — 价格唯一来源(FR1 / AC3)", () => {
  it("规则内数量返回规则价与总价", async () => {
    const out = await call("get_quote", { product_code: "SKU-001", quantity: 150 });
    expect(out).toContain("9.00");
    expect(out).toContain("1350.00");
    expect(out).toContain("CNY");
  });

  it("档位边界精确(99 走首档,100 走次档)", async () => {
    expect(await call("get_quote", { product_code: "SKU-001", quantity: 99 })).toContain("12.00");
    expect(await call("get_quote", { product_code: "SKU-001", quantity: 100 })).toContain("9.00");
  });

  it("产品不存在时明确告知且不含任何价格数字", async () => {
    const out = await call("get_quote", { product_code: "SKU-NOPE", quantity: 10 });
    expect(out).toMatch(/未找到|不存在/);
    expect(out).not.toMatch(/\d+\.\d{2}/);
  });

  it("低于起订量时说明起订量,不给单价", async () => {
    const out = await call("get_quote", { product_code: "SKU-001", quantity: 3 });
    expect(out).toContain("10");
    expect(out).toMatch(/起订/);
  });

  it("非法数量被拒绝", async () => {
    const out = await call("get_quote", { product_code: "SKU-001", quantity: 0 });
    expect(out).toMatch(/数量/);
    expect(out).not.toMatch(/\d+\.\d{2}/);
  });

  it("规则未覆盖时输出显式的「无法报价」信号,供模型转人工", async () => {
    upsertProduct(db, {
      code: "SKU-GAP",
      name: "空隙商品",
      priceRules: [{ minQty: 1, maxQty: 10, unitPriceMinor: 500, currency: "CNY", moq: null }],
    });
    const out = await call("get_quote", { product_code: "SKU-GAP", quantity: 50 });
    expect(out).toMatch(/无法报价/);
    expect(out).not.toMatch(/\d+\.\d{2}/);
  });
});

describe("search_products / get_product_details(FR5.5 / FR5.1)", () => {
  it("按关键词返回产品编码与名称", async () => {
    const out = await call("search_products", { query: "马克杯" });
    expect(out).toContain("SKU-001");
    expect(out).toContain("陶瓷马克杯");
  });

  it("无命中时返回明确的空结果", async () => {
    expect(await call("search_products", { query: "宇宙飞船" })).toMatch(/没有找到|无匹配/);
  });

  it("详情包含规格但不暴露价格档位", async () => {
    const out = await call("get_product_details", { product_code: "SKU-001" });
    expect(out).toContain("350ml");
    expect(out).not.toContain("12.00");
    expect(out).not.toContain("9.00");
  });

  it("详情查不到时不编造", async () => {
    expect(await call("get_product_details", { product_code: "SKU-NOPE" })).toMatch(/未找到|不存在/);
  });
});

describe("search_faq(FR3.1 / FR3.2)", () => {
  beforeEach(() => {
    upsertFaq(db, { question: "支持定制 logo 吗", answer: "支持,起订量 100 件,需提供矢量图。" });
    upsertFaq(db, { question: "发货时间", answer: "现货 48 小时内发出,定制款 7–10 个工作日。" });
  });

  it("命中时返回库内标准答案", async () => {
    const out = await call("search_faq", { query: "定制 logo" });
    expect(out).toContain("起订量 100 件");
  });

  it("未命中时只返回内部控制信号，不把检索状态交给客户", async () => {
    const output = await call("search_faq", { query: "你们公司股价多少" });
    expect(output).toContain("内部检索结果");
    expect(output).toContain("不得向客户提及");
  });
});

describe("confirmed document fact tools", () => {
  beforeEach(() => {
    const content = "Certificate of Analysis\nProduct Retatrutide CAS No.: 2381089-83-2\nProduct No.: RET\nBatch No.: RET-26032001\nPurity: 99.8%";
    const documentId = importKnowledgeDocument(db, { scope: "product", title: "RET COA", content });
    saveDocumentAnalysis(db, documentId, "RET.pdf", analyzeDocument("RET COA", content));
  });

  it("returns only exact confirmed quality fields", async () => {
    const out = await call("lookup_quality_report", { product: "Retatrutide", batch_no: "RET-26032001", field: "cas_number" });
    expect(out).toContain("2381089-83-2");
    expect(out).toContain("RET-26032001");
  });

  it("does not substitute a report for another batch", async () => {
    const out = await call("lookup_quality_report", { product: "Retatrutide", batch_no: "OTHER" });
    expect(out).toContain("未找到已确认");
    expect(out).not.toContain("2381089-83-2");
  });
});

describe("escalate_to_human(FR1.4 / FR3.2)", () => {
  it("落库为待处理工单,并带上服务端的 wa_id", async () => {
    await call("escalate_to_human", { reason: "客户要求超出规则的批发价" });
    const rows = listEscalations(db, "pending");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ waId: WA_ID, reason: "客户要求超出规则的批发价", status: "pending" });
  });

  it("即使模型在参数里塞别的号码,落库的仍是服务端 wa_id(防冒充)", async () => {
    await call("escalate_to_human", { reason: "测试", wa_id: "8699999999999" } as never);
    expect(listEscalations(db, "pending")[0]).toMatchObject({ waId: WA_ID });
  });

  it("返回给模型的是确认语,不承诺具体处理时间", async () => {
    const out = await call("escalate_to_human", { reason: "测试" });
    expect(out).toMatch(/已记录|已转/);
  });
});

describe("多客户工具隔离(AC9 工具层)", () => {
  it("为不同 wa_id 构造的工具各自写入各自的工单", async () => {
    const toolsA = createCustomerTools({ db, waId: "86138AAA" });
    const toolsB = createCustomerTools({ db, waId: "86138BBB" });
    const escalateA = toolsA.find((t) => t.name === "escalate_to_human")!;
    const escalateB = toolsB.find((t) => t.name === "escalate_to_human")!;

    await escalateA.execute("c1", { reason: "A 的问题" } as never, undefined, undefined, undefined as never);
    await escalateB.execute("c2", { reason: "B 的问题" } as never, undefined, undefined, undefined as never);

    const rows = listEscalations(db, "pending");
    expect(rows.find((r) => r.waId === "86138AAA")?.reason).toBe("A 的问题");
    expect(rows.find((r) => r.waId === "86138BBB")?.reason).toBe("B 的问题");
  });
});
