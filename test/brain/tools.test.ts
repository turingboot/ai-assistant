/**
 * T5:5 个电商工具 —— SPEC §3.1 能力清单的全部实现。
 *
 * 关键断言:工具是「结构性防线」而非提示词约束——
 *  - 价格只可能来自 get_quote 的规则引擎输出
 *  - wa_id 由服务端闭包注入,工具参数里根本没有客户身份字段
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import { upsertProduct } from "../../src/domain/postgres/products.js";
import { upsertFaq } from "../../src/domain/postgres/faqs.js";
import { listEscalations } from "../../src/domain/postgres/escalations.js";
import { analyzeDocument, saveDocumentAnalysis } from "../../src/domain/postgres/documentFacts.js";
import { importKnowledgeDocument } from "../../src/domain/postgres/knowledge.js";
import type { AsyncSemanticIndex } from "../../src/domain/postgres/semanticIndex.js";
import { createCustomerTools } from "../../src/brain/tools/index.js";
import { createPriceVersion, publishPriceVersion } from "../../src/domain/postgres/priceVersions.js";

let db: Database;
let dispose: () => Promise<void>;
const WA_ID = "8613800001111";

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase(); db = fixture.db; dispose = fixture.dispose;
  await upsertProduct(db, {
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
afterEach(async () => { await dispose(); });

function tools() {
  return createCustomerTools({ db, waId: WA_ID });
}

async function call(name: string, args: Record<string, unknown>, available = tools()): Promise<string> {
  const tool = available.find((t) => t.name === name);
  if (!tool) throw new Error(`工具 ${name} 不存在`);
  const result = await tool.execute(
    "call-1",
    args as never,
    undefined,
    undefined,
    undefined as never,
  );
  return result.content.map((c) => ("text" in c ? c.text : "")).join("");
}

describe("能力清单", () => {
  it("暴露受限的客服工具", async () => {
    expect(tools().map((t) => t.name).sort()).toEqual([
      "escalate_to_human",
      "get_product_details",
      "get_quote",
      "load_skill",
      "lookup_verified_fact",
      "retrieve_knowledge",
      "search_products",
    ]);
  });

  it("load_skill returns playbook body for registered skills", async () => {
    const body = await call("load_skill", { name: "pricing" });
    expect(body).toContain("get_quote");
    expect(body).toContain("Reply strategy");
    expect(await call("load_skill", { name: "nope" })).toMatch(/Unknown skill/i);
  });

  it("没有任何工具接受客户身份参数(身份只能来自服务端)", async () => {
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
    expect(out).toContain("exact-quantity quote response contract");
    expect(out).toContain("state both Unit price and Total");
    expect(out).toContain("9.00");
    expect(out).toContain("1350.00");
    expect(out).toContain("CNY");
  });

  it("档位边界精确(99 走首档,100 走次档)", async () => {
    expect(await call("get_quote", { product_code: "SKU-001", quantity: 99 })).toContain("12.00");
    expect(await call("get_quote", { product_code: "SKU-001", quantity: 100 })).toContain("9.00");
  });

  it("查不到产品时输出内部控制信号,既不给价也不宣称该产品没有价格", async () => {
    // 未知货号会退回整句解析(模型常把整句塞进 product_code),解析不出就是一次
    // 「检索未命中」——不等于「该产品无价」。所以这里给的是内部指令而不是
    // 面向客户的话术,以免模型把 lookup miss 讲成商品不存在。
    const out = await call("get_quote", { product_code: "SKU-NOPE", quantity: 10 });
    expect(out).toContain("[INTERNAL");
    expect(out).toMatch(/lookup miss/i);
    expect(out).toMatch(/Do not tell the customer the product has no price/i);
    expect(out).not.toMatch(/\d+\.\d{2}/);
  });

  it("低于起订量时说明起订量,不给单价", async () => {
    const out = await call("get_quote", { product_code: "SKU-001", quantity: 3 });
    expect(out).toContain("10");
    expect(out).toMatch(/MOQ/i);
  });

  it("非法数量被拒绝", async () => {
    const out = await call("get_quote", { product_code: "SKU-001", quantity: 0 });
    expect(out).toMatch(/Invalid quantity/i);
    expect(out).not.toMatch(/\d+\.\d{2}/);
  });

  it("规则未覆盖时输出显式的「无法报价」信号,供模型转人工", async () => {
    await upsertProduct(db, {
      code: "SKU-GAP",
      name: "空隙商品",
      priceRules: [{ minQty: 1, maxQty: 10, unitPriceMinor: 500, currency: "CNY", moq: null }],
    });
    const out = await call("get_quote", { product_code: "SKU-GAP", quantity: 50 });
    expect(out).toMatch(/cannot quote/i);
    expect(out).not.toMatch(/\d+\.\d{2}/);
  });

  it("按 query 查询时可回退到后台产品表的正式价格规则", async () => {
    const out = await call("get_quote", { query: "SKU-001" });
    expect(out).toContain("SKU-001");
    expect(out).toContain("12.00");
    expect(out).toContain("9.00");
  });

  it("prefers an exact product name over broad keyword matches", async () => {
    await upsertProduct(db, {
      code: "SEMAX-10",
      name: "Semax",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 1000, currency: "USD", moq: null }],
    });
    await upsertProduct(db, {
      code: "SEMAX-30",
      name: "Semax m",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 3000, currency: "USD", moq: null }],
    });

    const out = await call("get_quote", { query: "Semax m" });
    expect(out).toContain("SEMAX-30");
    expect(out).toContain("30.00");
    expect(out).not.toContain("SEMAX-10");
  });

  it("asks for specification when an exact name has multiple real variants", async () => {
    await upsertProduct(db, {
      code: "AOD-5",
      name: "AOD9604",
      spec: "5mg",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 5000, currency: "USD", moq: null }],
    });
    await upsertProduct(db, {
      code: "AOD-10",
      name: "AOD9604",
      spec: "10mg",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 10000, currency: "USD", moq: null }],
    });

    const out = await call("get_quote", { query: "AOD9604" });
    expect(out).toContain("AOD-5");
    expect(out).toContain("AOD-10");
    expect(out).not.toContain("50.00 USD");
    expect(out).not.toContain("100.00 USD");
  });

  it("finds a manual product from a natural-language price question", async () => {
    const out = await call("get_quote", { query: "陶瓷马克杯多少钱" });
    expect(out).toContain("SKU-001");
    expect(out).toContain("12.00");
    expect(out).toContain("9.00");
  });

  it("natural-language quote with an exact SKU does not mix sibling specifications", async () => {
    await upsertProduct(db, {
      code: "10AD",
      name: "AOD9604",
      spec: "10mg*10vials",
      priceRules: [{ minQty: 1, maxQty: 19, unitPriceMinor: 16000, currency: "USD", moq: null }],
    });
    await upsertProduct(db, {
      code: "5AD",
      name: "AOD9604",
      spec: "5mg*10vials",
      priceRules: [{ minQty: 1, maxQty: 19, unitPriceMinor: 9000, currency: "USD", moq: null }],
    });

    const out = await call("get_quote", { query: "10AD 1个多少钱", quantity: 1 });
    expect(out).toContain("10AD");
    expect(out).toContain("160.00");
    expect(out).not.toContain("90.00");
  });

  it("treats a short SKU as an exact identifier instead of a prefix", async () => {
    await upsertProduct(db, {
      code: "RT5",
      name: "Retatrutide",
      spec: "5mg*10vials",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 10000, currency: "USD", moq: null }],
    });
    await upsertProduct(db, {
      code: "RT50",
      name: "Retatrutide",
      spec: "50mg*10vials",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 28500, currency: "USD", moq: null }],
    });

    const out = await call("get_quote", { query: "RT5" });
    expect(out).toContain("RT5");
    expect(out).toContain("100.00");
    expect(out).not.toContain("RT50");
    expect(out).not.toContain("285.00");
  });

  it("resolves a named product and stated strength to its single SKU", async () => {
    await upsertProduct(db, {
      code: "RT40",
      name: "Retatrutide",
      spec: "40mg*10vials",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 25000, currency: "USD", moq: null }],
    });
    await upsertProduct(db, {
      code: "RT50",
      name: "Retatrutide",
      spec: "50mg*10vials",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 28500, currency: "USD", moq: null }],
    });

    const out = await call("get_quote", { query: "Retatrutide 50mg多少钱" });
    expect(out).toContain("RT50");
    expect(out).toContain("285.00");
    expect(out).not.toContain("RT40");
    expect(out).not.toContain("250.00");
  });

  it("quotes a code containing spaces and slashes from a full customer sentence", async () => {
    await upsertProduct(db, {
      code: "AA10 35/15",
      name: "Acetic Acid solution 1 %",
      spec: "10ml*10vials",
      priceRules: [{ minQty: 1, maxQty: 19, unitPriceMinor: 1400, currency: "USD", moq: null }],
    });
    await upsertProduct(db, {
      code: "AA3 30/15",
      name: "Acetic Acid solution 1 %",
      spec: "3ml*10vials",
      priceRules: [{ minQty: 1, maxQty: 19, unitPriceMinor: 1000, currency: "USD", moq: null }],
    });

    const query = "AA3 30/15 Acetic Acid solution 1 % 3ml*10vials 1-19:10.00 USD 这个明明有价格啊";
    expect(await call("get_quote", { query })).toContain("10.00");
    expect(await call("get_quote", { product_code: query, quantity: 1 })).toContain("10.00");
    expect(await call("get_quote", { product_code: query, quantity: 1 })).not.toContain("14.00");
  });

  it("extracts a PDF SKU from a natural-language quote query", async () => {
    const version = await createPriceVersion(db, {
      filename: "catalog.pdf",
      storagePath: "data/catalog.pdf",
      sha256: "catalog",
      fileSize: 1,
    }, "native", [{
      sku: "ET10",
      productName: "Epithalon",
      specification: "10mg*10vials",
      priceUsdMinor: 4400,
      priceTier20Minor: null,
      priceTier50Minor: null,
      testReportUrl: null,
      sourcePage: 1,
      sourceRowBbox: [1, 2, 3, 4],
      parseConfidence: 0.95,
    }], "test");
    expect(await publishPriceVersion(db, version.versionId)).toEqual({ ok: true });

    expect(await call("get_quote", { query: "ET10 price please" })).toContain("44.00");
    expect(await call("get_quote", { product_code: "ET10", quantity: 10 })).toContain("44.00");
  });

  it("searches published PDF products by SKU", async () => {
    const version = await createPriceVersion(db, {
      filename: "catalog-search.pdf",
      storagePath: "data/catalog-search.pdf",
      sha256: "catalog-search",
      fileSize: 1,
    }, "native", [{
      sku: "ET10",
      productName: "Epithalon",
      specification: "10mg*10vials",
      priceUsdMinor: 4400,
      priceTier20Minor: null,
      priceTier50Minor: null,
      testReportUrl: null,
      sourcePage: 1,
      sourceRowBbox: [1, 2, 3, 4],
      parseConfidence: 0.95,
    }], "test");
    expect(await publishPriceVersion(db, version.versionId)).toEqual({ ok: true });

    const out = await call("search_products", { query: "ET10" });
    expect(out).toContain("ET10");
    expect(out).toContain("Epithalon");
  });
});

describe("search_products / get_product_details(FR5.5 / FR5.1)", () => {
  it("按关键词返回产品编码与名称", async () => {
    const out = await call("search_products", { query: "马克杯" });
    expect(out).toContain("SKU-001");
    expect(out).toContain("陶瓷马克杯");
  });

  it("returns a matched product description as evidence", async () => {
    await upsertProduct(db, { code: "AP10", name: "Adipotide", description: "healing medicine", priceRules: [] });
    const out = await call("search_products", { query: "healing medicine" });
    expect(out).toContain("AP10");
    expect(out).toContain("Description: healing medicine");
  });

  it("marks search rows as candidates that still require description-based qualification", async () => {
    const out = await call("search_products", { query: "马克杯" });
    expect(out).toContain("INTERNAL ranked product candidates");
    expect(out).toContain("Candidate presence is not proof of relevance");
    expect(out).toContain("Description directly supports");
  });

  it("returns a description-grounded broad catalog overview ranked by family coverage", async () => {
    for (let i = 0; i < 4; i += 1) {
      await upsertProduct(db, {
        code: `MAIN-${i}`,
        name: "Main Family",
        description: "运动营养与日常恢复方向",
        spec: `${i}mg`,
        priceRules: [],
      });
    }
    for (let i = 0; i < 2; i += 1) {
      await upsertProduct(db, {
        code: `SKIN-${i}`,
        name: "Skin Family",
        description: "护肤与日常保湿方向",
        spec: `${i}ml`,
        priceRules: [],
      });
    }

    const out = await call("search_products", { query: "你们有什么产品", catalog_overview: true });
    expect(out).toContain("INTERNAL catalog-overview candidates");
    expect(out).toContain("ranked by SKU/specification coverage, not by sales");
    expect(out).toContain("Family: Main Family");
    expect(out).toContain("Catalog coverage: 4 SKUs");
    expect(out).toContain("Description excerpt: 运动营养与日常恢复方向");
    expect(out).toContain("Family: Skin Family");
    expect(out.match(/Family: Main Family/gu)).toHaveLength(1);
    expect(out.indexOf("Family: Main Family")).toBeLessThan(out.indexOf("Family: Skin Family"));
  });

  it("aggregates all lexical category matches by family before presenting candidates", async () => {
    for (let i = 0; i < 12; i += 1) {
      await upsertProduct(db, {
        code: `SPORT-${String(i).padStart(2, "0")}`,
        name: "Sports Family",
        description: "运动营养品类",
        spec: `${i}mg`,
        priceRules: [],
      });
    }
    await upsertProduct(db, {
      code: "RECOVERY-1",
      name: "Recovery Family",
      description: "运动营养品类",
      spec: "1mg",
      priceRules: [],
    });

    const out = await call("search_products", { query: "你们有哪些运动营养类商品吗", category_search: true });
    expect(out).toContain("category-family candidates aggregated");
    expect(out).toContain("Family: Sports Family");
    expect(out).toContain("SPORT-11 (11mg)");
    expect(out).toContain("Family: Recovery Family");
    expect(out.match(/Family: Sports Family/gu)).toHaveLength(1);
  });

  it("marks explicit family expansion as verified catalog specifications", async () => {
    await upsertProduct(db, {
      code: "LC600",
      name: "L Carnitine",
      description: "左旋肉碱",
      spec: "600mg/10ml",
      priceRules: [],
    });
    await upsertProduct(db, {
      code: "LC500",
      name: "L-Carnitine",
      spec: "500mg*10vials",
      priceRules: [],
    });

    const out = await call("search_products", { query: "左旋肉碱", include_family_variants: true });
    expect(out).toContain("verified catalog family variants");
    expect(out).toContain("LC600");
    expect(out).toContain("LC500");
    expect(out).toContain("list the distinct specifications even when Description is absent");
  });

  it("无命中时返回明确的空结果", async () => {
    const out = await call("search_products", { query: "宇宙飞船" });
    expect(out).toContain("INTERNAL product-search result");
    expect(out).toContain("Do not mention searching");
    expect(out).toContain("Do not escalate");
    expect(out).not.toContain("colleague");
    expect(out).not.toContain("宇宙飞船");
  });

  it("详情包含规格但不暴露价格档位", async () => {
    const out = await call("get_product_details", { product_code: "SKU-001" });
    expect(out).toContain("350ml");
    expect(out).not.toContain("12.00");
    expect(out).not.toContain("9.00");
  });

  it("详情查不到时不编造", async () => {
    expect(await call("get_product_details", { product_code: "SKU-NOPE" })).toMatch(/No product found/i);
  });
});

describe("retrieve_knowledge(FR3.1 / FR3.2)", () => {
  function semanticHarness() {
    const embed = vi.fn(async (terms: readonly string[]) => terms.map((_, index) => [index + 1]));
    const index = {
      search: vi.fn<AsyncSemanticIndex["search"]>().mockResolvedValue([]),
      searchFaq: vi.fn<AsyncSemanticIndex["searchFaq"]>().mockResolvedValue([]),
      upsert: vi.fn(), removeByDocument: vi.fn(), upsertFaq: vi.fn(), removeFaq: vi.fn(),
      upsertProduct: vi.fn(), removeProduct: vi.fn(), searchProduct: vi.fn(),
    } satisfies AsyncSemanticIndex;
    const available = createCustomerTools({ db, waId: WA_ID, semanticSearch: { index, provider: { embed } } });
    const retrieve = (query: string, query_zh?: string) => call("retrieve_knowledge", { query, query_zh }, available);
    return { embed, index, retrieve };
  }

  beforeEach(async () => {
    await upsertFaq(db, { question: "支持定制 logo 吗", answer: "支持,起订量 100 件,需提供矢量图。" });
    await upsertFaq(db, { question: "发货时间", answer: "现货 48 小时内发出,定制款 7–10 个工作日。" });
  });

  it("命中时返回库内标准答案", async () => {
    const out = await call("retrieve_knowledge", { query: "定制 logo" });
    expect(out).toContain("起订量 100 件");
  });

  it("中英文查询只生成一次向量，FAQ 索引异常时文档仍使用两种向量", async () => {
    const { embed, index, retrieve } = semanticHarness();
    index.searchFaq.mockRejectedValueOnce(new Error("FAQ index unavailable"));
    expect(await retrieve("when will it ship?", "发货时间")).toContain("48 小时");
    expect(embed).toHaveBeenCalledExactlyOnceWith(["when will it ship?", "发货时间"]);
    expect(index.searchFaq.mock.calls.map(([vector]) => vector)).toEqual([[1]]);
    expect(index.search.mock.calls.map(([vector]) => vector)).toEqual([[1], [2]]);
  });

  it("相同的中英文查询只检索一次，文档索引异常时保留 FAQ 语义命中", async () => {
    const { embed, index, retrieve } = semanticHarness();
    const faqId = await upsertFaq(db, { question: "退款方式", answer: "原路退回" });
    index.searchFaq.mockResolvedValueOnce([{ faqId, distance: 0.1 }]);
    index.search.mockRejectedValueOnce(new Error("document index unavailable"));
    expect(await retrieve("资金返还", "资金返还")).toContain("原路退回");
    expect(embed).toHaveBeenCalledExactlyOnceWith(["资金返还"]);
    expect(index.search).toHaveBeenCalledTimes(1);
  });

  it("向量服务失败时 FAQ 与知识文档都能使用关键词检索", async () => {
    const { embed, index, retrieve } = semanticHarness();
    embed.mockRejectedValue(new Error("provider unavailable"));
    await importKnowledgeDocument(db, { scope: "general", title: "售后说明", content: "外箱破损请拍照留存。" });
    expect(await retrieve("发货时间")).toContain("48 小时");
    expect(await retrieve("外箱破损")).toContain("请拍照留存");
    expect(embed).toHaveBeenCalledTimes(2);
    expect(index.searchFaq).not.toHaveBeenCalled();
    expect(index.search).not.toHaveBeenCalled();
  });

  it("FAQ 未命中时检索已启用的普通知识资料", async () => {
    await importKnowledgeDocument(db, {
      scope: "general",
      title: "售后包装说明",
      content: "外箱如有破损，请在签收后 24 小时内拍照并联系客服处理。",
    });

    const out = await call("retrieve_knowledge", { query: "外箱如有破损，请在签收后 24 小时内拍照" });
    expect(out).toContain("签收后 24 小时内拍照");
  });

  it("未命中时只返回内部控制信号，不把检索状态交给客户", async () => {
    const output = await call("retrieve_knowledge", { query: "你们公司股价多少" });
    expect(output).toContain("INTERNAL retrieval result");
    expect(output).toContain("Never mention FAQ, knowledge base, retrieval or hits to the customer");
  });
});

describe("scanned report retrieval", () => {
  it("flags an unreadable HPLC report instead of claiming it is missing", async () => {
    const documentId = await importKnowledgeDocument(db, {
      scope: "general",
      title: "RET-26032001 HPLC.pdf",
      content: "-- 1 of 1 --",
    });
    await saveDocumentAnalysis(db, documentId, "RET-26032001 HPLC.pdf", analyzeDocument("RET-26032001 HPLC.pdf", "-- 1 of 1 --"));

    const out = await call("retrieve_knowledge", { query: "RET-26032001 HPLC tests" });

    expect(out).toContain("scanned HPLC report");
    expect(out).toContain("Do not invent test items");
    expect(await listEscalations(db, "pending")).toHaveLength(0);
  });
});

describe("confirmed document fact tools", () => {
  beforeEach(async () => {
    const content = "Certificate of Analysis\nProduct Retatrutide CAS No.: 2381089-83-2\nProduct No.: RET\nBatch No.: RET-26032001\nPurity: 99.8%";
    const documentId = await importKnowledgeDocument(db, { scope: "product", title: "RET COA", content });
    await saveDocumentAnalysis(db, documentId, "RET.pdf", analyzeDocument("RET COA", content));
  });

  it("returns only exact confirmed quality fields", async () => {
    const out = await call("lookup_verified_fact", { kind: "quality_report", product: "Retatrutide", batch_no: "RET-26032001", field: "cas_number" });
    expect(out).toContain("2381089-83-2");
    expect(out).toContain("RET-26032001");
  });

  it("treats a COA Product No. as a quality-report field rather than a catalog SKU", async () => {
    const out = await call("lookup_verified_fact", {
      kind: "quality_report", product: "Retatrutide", batch_no: "RET-26032001", field: "Product No.",
    });

    expect(out).toContain("product_code: RET");
    expect(out).toContain("Product No.: RET");
  });

  it("returns a COA peptide sequence instead of an HPLC Sequence Name", async () => {
    const content = `### 【COA 表头与基本信息】
- 产品名称 (Product)：Tirzepatide
- 产品编号 (Product No.)：N/A
- CAS No.：2023788-19-2
- 分子式 (Molecular Formula)：C225H348N48O68
- Sequence: Tyr-Aib-Glu-Gly-Thr-Phe
- 批次号 (Batch No.)：TRD-26040101
- 检验结论 (Conclusion)：Conforms`;
    const documentId = await importKnowledgeDocument(db, { scope: "general", title: "TRD COA", content });
    await saveDocumentAnalysis(db, documentId, "TRD COA.pdf", analyzeDocument("TRD COA", content));

    const out = await call("lookup_verified_fact", {
      kind: "quality_report", product: "Tirzepatide", batch_no: "TRD-26040101", field: "Sequence",
    });

    expect(out).toContain("sequence: Tyr-Aib-Glu-Gly-Thr-Phe");
  });

  it("returns the structured Storage row when the customer asks with its report label", async () => {
    const content = `Certificate of Analysis
Product Retatrutide CAS No.: 2381089-83-2
Product No.: RET
Batch No.: RET-26032001

ITEMS SPECIFICATIONS RESULTS
Storage 2-8 C N/A
Purity(HPLC) NLT 98.0% 99.3%`;
    const documentId = await importKnowledgeDocument(db, { scope: "general", title: "RET storage COA", content });
    await saveDocumentAnalysis(db, documentId, "RET storage COA.pdf", analyzeDocument("RET storage COA", content));

    const out = await call("lookup_verified_fact", {
      kind: "quality_report", product: "Retatrutide", batch_no: "RET-26032001", field: "Storage",
    });

    expect(out).toContain("storage");
    expect(out).toContain("Specification: 2-8 C");
    expect(out).not.toContain("99.3%");
  });

  it("does not present retained HPLC fields as COA evidence when Storage is unavailable", async () => {
    const hplc = `Single Injection Report
Product name:
Retatrutide
Sample name:
RET-26032001
Instrument:
SB-066
Inj. volume:
10.000`;
    const documentId = await importKnowledgeDocument(db, { scope: "general", title: "RET HPLC only", content: hplc });
    await saveDocumentAnalysis(db, documentId, "RET HPLC only.pdf", analyzeDocument("RET HPLC only", hplc));

    const out = await call("lookup_verified_fact", {
      kind: "quality_report",
      product: "Retatrutide",
      batch_no: "RET-26032001",
      field: "Storage",
    });

    expect(out).toContain("NO_VERIFIED_EVIDENCE");
    expect(out).toContain("does not state this field");
    expect(out).not.toContain("Available confirmed fields");
    expect(out).not.toContain("injection_volume");
  });

  it("does not substitute a report for another batch", async () => {
    const out = await call("lookup_verified_fact", { kind: "quality_report", product: "Retatrutide", batch_no: "OTHER" });
    expect(out).toContain("no confirmed field found");
    expect(out).not.toContain("2381089-83-2");
  });

  it("returns a complete COA test item as an evidence-backed quality result", async () => {
    const content = `Certificate of Analysis
Product Retatrutide CAS No.: 2381089-83-2
Product No.: RET
Batch No.: RET-26032001

ITEMS SPECIFICATIONS RESULTS
Amino acid content
Tyr: 2.7-3.3
Aib: 1.8-2.2
3.0
2.0
Conforms
Purity(HPLC) NLT 98.0% 99.3%`;
    const documentId = await importKnowledgeDocument(db, { scope: "general", title: "RET amino COA", content });
    await saveDocumentAnalysis(db, documentId, "RET amino COA.pdf", analyzeDocument("RET amino COA", content));

    const out = await call("lookup_verified_fact", {
      kind: "quality_report",
      product: "Retatrutide",
      batch_no: "RET-26032001",
      field: "Amino acid content",
    });

    expect(out).toContain("amino_acid_content");
    expect(out).toContain("Tyr: spec 2.7-3.3");
    expect(out).toContain("3.0");
    expect(out).toContain("Conforms");
  });

  it("separates amino-acid specifications from observed values without model paraphrasing", async () => {
    const content = `Certificate of Analysis
Product Retatrutide CAS No.: 2381089-83-2
Product No.: RET
Batch No.: RET-26032001

ITEMS SPECIFICATIONS RESULTS
Amino acid content
Tyr: 2.7-3.3
Aib: 1.8-2.2
3.0
2.0
Conforms`;
    const documentId = await importKnowledgeDocument(db, { scope: "general", title: "RET exact COA", content });
    await saveDocumentAnalysis(db, documentId, "RET exact COA.pdf", analyzeDocument("RET exact COA", content));

    const reply = await call("lookup_verified_fact", {
      kind: "quality_report",
      product: "Retatrutide",
      batch_no: "RET-26032001",
      field: "amino acid",
    });

    expect(reply).toContain("Tyr: spec 2.7-3.3; observed 3.0");
    expect(reply).toContain("Aib: spec 1.8-2.2; observed 2.0");
    expect(reply).toContain("Conforms");
    expect(reply).not.toContain("1.8〜2.2");
  });

  it("returns the requested sodium-ion field instead of another COA field", async () => {
    const content = `Certificate of Analysis
Product Retatrutide CAS No.: 2381089-83-2
Product No.: RET
Batch No.: RET-26032001

ITEMS SPECIFICATIONS RESULTS
pH 6.5-8.5 7.2
Sodium ion 1.0-2.0% 1.5%`;
    const documentId = await importKnowledgeDocument(db, { scope: "general", title: "RET ion COA", content });
    await saveDocumentAnalysis(db, documentId, "RET ion COA.pdf", analyzeDocument("RET ion COA", content));

    const reply = await call("lookup_verified_fact", {
      kind: "quality_report",
      product: "Retatrutide",
      batch_no: "RET-26032001",
      field: "Sodium ion",
    });
    expect(reply).toContain("Specification: 1.0-2.0%");
    expect(reply).toContain("Observed result: 1.5%");
    expect(reply).not.toContain("7.2");
  });

  it("requires a batch number instead of mixing multiple COA reports", async () => {
    const content = `Certificate of Analysis
Product Retatrutide CAS No.: 2381089-83-2
Product No.: RET
Batch No.: RET-26032002

ITEMS SPECIFICATIONS RESULTS
Purity(HPLC) NLT 98.0% 99.1%`;
    const documentId = await importKnowledgeDocument(db, { scope: "general", title: "RET second COA", content });
    await saveDocumentAnalysis(db, documentId, "RET second COA.pdf", analyzeDocument("RET second COA", content));

    const out = await call("lookup_verified_fact", { kind: "quality_report", product: "Retatrutide", field: "purity_hplc" });

    expect(out).toContain("NO_VERIFIED_EVIDENCE");
    expect(out).toContain("several batches");
    expect(out).not.toContain("99.1%");
  });

  it("links generic HPLC header fields to the matching COA batch", async () => {
    const coa = `Certificate of Analysis
Product Retatrutide CAS No.: 2381089-83-2
Product No.: RET
Batch No.: RET-26032001

ITEMS SPECIFICATIONS RESULTS
Purity(HPLC) NLT 98.0% 99.3%`;
    const coaId = await importKnowledgeDocument(db, { scope: "general", title: "RET COA", content: coa });
    await saveDocumentAnalysis(db, coaId, "RET COA.pdf", analyzeDocument("RET COA", coa));
    const hplc = `Single Injection Report
Sample name:
RET-26032001
Instrument:
SB-066
Acq. method:
RET-20260224.amx
Processing method:
*Sample.pmx
Inj. volume:
10.000`;
    const hplcId = await importKnowledgeDocument(db, { scope: "general", title: "RET HPLC", content: hplc });
    await saveDocumentAnalysis(db, hplcId, "RET HPLC.pdf", analyzeDocument("RET HPLC", hplc));

    expect(await call("lookup_verified_fact", {
      kind: "quality_report", product: "Retatrutide", batch_no: "RET-26032001", field: "Processing method",
    })).toContain("*Sample.pmx");
    // 模型用报告上的缩写字段名也能落到 injection_volume,不需要服务端维护问法词表
    expect(await call("lookup_verified_fact", {
      kind: "quality_report", product: "Retatrutide", batch_no: "RET-26032001", field: "Inj. volume",
    })).toContain("10.000");
  });

  it("refuses an unknown field instead of answering with a neighbouring one", async () => {
    const out = await call("lookup_verified_fact", {
      kind: "quality_report", product: "Retatrutide", batch_no: "RET-26032001", field: "heavy metals",
    });
    expect(out).toContain("NO_VERIFIED_EVIDENCE");
    expect(out).not.toContain("99.8%");
  });
});

describe("escalate_to_human(FR1.4 / FR3.2)", () => {
  it("落库为待处理工单,并带上服务端的 wa_id", async () => {
    await call("escalate_to_human", { reason: "客户要求超出规则的批发价" });
    const rows = await listEscalations(db, "pending");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ waId: WA_ID, reason: "客户要求超出规则的批发价", status: "pending" });
  });

  it("即使模型在参数里塞别的号码,落库的仍是服务端 wa_id(防冒充)", async () => {
    await call("escalate_to_human", { reason: "测试", wa_id: "8699999999999" } as never);
    expect((await listEscalations(db, "pending"))[0]).toMatchObject({ waId: WA_ID });
  });

  it("返回给模型的是确认语,不承诺具体处理时间", async () => {
    const out = await call("escalate_to_human", { reason: "测试" });
    expect(out).toMatch(/human follow-up ticket has been recorded/i);
    expect(out).toMatch(/do not promise a response time/i);
    expect(out).not.toMatch(/shortly/i);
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

    const rows = await listEscalations(db, "pending");
    expect(rows.find((r) => r.waId === "86138AAA")?.reason).toBe("A 的问题");
    expect(rows.find((r) => r.waId === "86138BBB")?.reason).toBe("B 的问题");
  });
});
