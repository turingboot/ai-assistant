/**
 * 换品类验收:一个卖服装的商家,只改配置和数据,不改一行 `src/`。
 *
 * 这是整套改造的验证点。前面四个阶段各自把一处品类假设从代码搬到配置:
 *   - attribute_defs 的 spec 维度   取代写死的剂量正则
 *   - products.attrs                取代「规格是一个自由文本串」
 *   - document_facts.scope          取代写死的 batch_no 列
 *   - document_templates.fact_types 取代封闭的事实类别与 kind 枚举
 * 如果这些接缝划对了,下面这段就应该跑得通;跑不通就说明还有品类假设没拔掉。
 *
 * 全篇不出现任何剂量单位、批号、COA、CAS。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import { deleteAttributeDef, upsertAttributeDef } from "../../src/domain/postgres/attributes.js";
import { upsertDocumentTemplate, listFactTypes } from "../../src/domain/postgres/documentTemplates.js";
import { upsertProduct, resolveProduct } from "../../src/domain/postgres/products.js";
import { importKnowledgeDocument } from "../../src/domain/postgres/knowledge.js";
import { saveDocumentAnalysis } from "../../src/domain/postgres/documentFacts.js";
import { createCustomerTools } from "../../src/brain/tools/index.js";

let db: Database;
let dispose: () => Promise<void>;

const WA_ID = "8613800002222";

/** 商家开店时做的全部配置 —— 没有一行代码 */
async function configureApparelStore(): Promise<void> {
  // 医药维度对服装无意义,去掉。这一步能做本身就说明维度是数据而不是代码。
  await deleteAttributeDef(db, "dose");
  await deleteAttributeDef(db, "cas");
  await deleteAttributeDef(db, "batch");

  await upsertAttributeDef(db, {
    key: "size", label: "尺码", valueKind: "enum",
    enumValues: ["XS", "S", "M", "L", "XL", "XXL"], roles: ["spec", "fact_scope"], priority: 10,
  });
  await upsertAttributeDef(db, {
    key: "color", label: "颜色", valueKind: "enum",
    enumValues: ["黑", "白", "藏青"], roles: ["spec"], priority: 20,
  });
  await upsertAttributeDef(db, {
    key: "season", label: "季节", valueKind: "pattern",
    pattern: "(20\\d{2})\\s*(?:春夏|秋冬)", roles: ["tag"], priority: 30,
  });

  // 服装的「单据」是成分与洗涤标,不是质检报告
  await upsertDocumentTemplate(db, {
    key: "care_label", label: "成分与洗涤标",
    matchHints: ["成分", "洗涤", "面料"],
    extractor: "llm",
    factTypes: ["care_label"],
    fields: [
      { key: "fabric", label: "面料成分", required: true },
      { key: "wash", label: "洗涤方式" },
    ],
  });
}

async function seedCatalog(): Promise<void> {
  const shirts: Array<{ code: string; size: string; color: string; price: number }> = [
    { code: "TS-L-BK", size: "L", color: "黑", price: 3900 },
    { code: "TS-L-WH", size: "L", color: "白", price: 3900 },
    { code: "TS-M-BK", size: "M", color: "黑", price: 3900 },
  ];
  for (const shirt of shirts) {
    await upsertProduct(db, {
      code: shirt.code,
      name: "纯棉圆领T恤",
      description: "260g 双纱重磅纯棉,不易变形",
      spec: `${shirt.size} / ${shirt.color}`,
      attrs: { size: shirt.size, color: shirt.color },
      priceRules: [
        { minQty: 1, maxQty: 9, unitPriceMinor: shirt.price, currency: "CNY", moq: 1 },
        { minQty: 10, maxQty: null, unitPriceMinor: shirt.price - 400, currency: "CNY", moq: 10 },
      ],
    });
  }
}

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase();
  db = fixture.db;
  dispose = fixture.dispose;
  await configureApparelStore();
  await seedCatalog();
});
afterEach(async () => { await dispose(); });

async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
  const tools = createCustomerTools({ db, waId: WA_ID, factKinds: await listFactTypes(db) });
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) throw new Error(`工具 ${name} 不存在`);
  const result = await tool.execute("call-1", args as never, undefined, undefined, undefined as never);
  return result.content.map((item) => ("text" in item ? item.text : "")).join("");
}

describe("服装品类:选品与报价", () => {
  it("说清尺码和颜色时锁定唯一 SKU 并报价", async () => {
    expect(await resolveProduct(db, "纯棉圆领T恤 L 黑")).toMatchObject({
      status: "unique", product: { code: "TS-L-BK" },
    });

    const quote = await callTool("get_quote", { query: "纯棉圆领T恤 L 黑", quantity: 12 });
    expect(quote).toContain("TS-L-BK");
    expect(quote).toContain("35.00");   // 10 件起的档位价
    expect(quote).toContain("420.00");  // 12 件总价
  });

  it("只说尺码时让客户在颜色里挑,不擅自选一个报价", async () => {
    const quote = await callTool("get_quote", { query: "纯棉圆领T恤 L" });
    expect(quote).toContain("TS-L-BK");
    expect(quote).toContain("TS-L-WH");
    expect(quote).not.toContain("TS-M-BK");
    // 没锁定 SKU 就不能出单价
    expect(quote).toMatch(/several SKUs|specification/i);
  });

  it("按描述里的词检索能找到商品", async () => {
    // 词法检索要求整串落在同一字段里(这个用例没开语义检索),所以用描述里
    // 确实出现的说法。这是检索本身的边界,与品类无关。
    const found = await callTool("search_products", { query: "重磅纯棉" });
    expect(found).toContain("纯棉圆领T恤");
  });
});

describe("服装品类:单据取证", () => {
  it("成分表的事实按尺码作用域存取,且只返回已确认的", async () => {
    const documentId = await importKnowledgeDocument(db, {
      scope: "product", title: "纯棉圆领T恤 成分与洗涤标", content: "面料成分与洗涤方式",
    });
    await saveDocumentAnalysis(db, documentId, "care.pdf", {
      documentType: "care_label",
      extractionStatus: "ready",
      summary: "成分与洗涤标",
      facts: [
        { factType: "care_label", productName: "纯棉圆领T恤", scope: { size: "L" },
          field: "fabric", value: "100% 棉", evidence: "面料成分:100% 棉", confidence: 1, status: "confirmed" },
        { factType: "care_label", productName: "纯棉圆领T恤",
          field: "wash", value: "30℃ 机洗", evidence: "洗涤:30℃ 机洗", confidence: 0.7, status: "needs_review" },
      ],
    });

    const confirmed = await callTool("lookup_verified_fact", {
      kind: "care_label", product: "纯棉圆领T恤", field: "fabric",
    });
    expect(confirmed).toContain("100% 棉");
    expect(confirmed).toContain("size: L");

    // 未确认的事实不能被引用 —— 这道闸门与品类无关
    const unconfirmed = await callTool("lookup_verified_fact", {
      kind: "care_label", product: "纯棉圆领T恤", field: "wash",
    });
    expect(unconfirmed).toContain("NO_VERIFIED_EVIDENCE");
    expect(unconfirmed).not.toContain("30℃");
  });

  it("kind 枚举来自已配置模板,包含服装的 care_label", async () => {
    const tools = createCustomerTools({ db, waId: WA_ID, factKinds: await listFactTypes(db) });
    const tool = tools.find((entry) => entry.name === "lookup_verified_fact")!;
    const schema = tool.parameters as { properties: { kind: { enum?: string[] } } };
    expect(schema.properties.kind.enum).toContain("care_label");
  });
});

describe("服装品类:自配标签维度进检索通路", () => {
  it("按季节维度打的标签落进分块标签表", async () => {
    const documentId = await importKnowledgeDocument(db, {
      scope: "general", title: "2026 春夏新品说明", content: "本批为 2026 春夏系列,采用轻薄面料。",
    });
    const tags = (await db.query<{ tag_type: string; tag_value: string }>(
      `SELECT DISTINCT t.tag_type, t.tag_value FROM knowledge_chunk_tags t
       JOIN knowledge_chunks c ON c.id = t.chunk_id WHERE c.document_id = $1`,
      [documentId],
    )).rows;
    expect(tags).toEqual(expect.arrayContaining([{ tag_type: "season", tag_value: "2026" }]));
  });
});
