/**
 * T4:产品/价格规则仓储层 —— 覆盖 FR5(产品管理)与 FR4(改完即时生效)。
 *
 * FR4 的「即时生效」不是靠缓存失效机制,而是结构性的:工具每次调用都查库,
 * 进程里不存在产品/价格的缓存副本。这里断言这一点。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import type { AsyncSemanticIndex } from "../../src/domain/postgres/semanticIndex.js";
import {
  expandProductFamilies,
  getProductByCode,
  getPriceRules,
  listProducts,
  quoteForProduct,
  searchProductsBySemantic,
  searchProductsByKeyword,
  upsertProduct,
} from "../../src/domain/postgres/products.js";

let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase(); db = fixture.db; dispose = fixture.dispose;
});

const sampleProduct = {
  code: "SKU-001",
  name: "陶瓷马克杯",
  description: "白色亚光釉,可定制 logo",
  spec: "350ml / 高 9.5cm",
  imageUrl: "https://example.com/mug.jpg",
  priceRules: [
    { minQty: 1, maxQty: 99, unitPriceMinor: 1200, currency: "CNY", moq: 10 },
    { minQty: 100, maxQty: null, unitPriceMinor: 900, currency: "CNY", moq: 10 },
  ],
};

describe("upsertProduct — 幂等写入(FR5.4)", () => {
  it("首次写入创建产品与价格规则", async () => {
    const result = await upsertProduct(db, sampleProduct);
    expect(result.ok).toBe(true);

    const product = await getProductByCode(db, "SKU-001");
    expect(product).toMatchObject({ code: "SKU-001", name: "陶瓷马克杯" });
    expect(await getPriceRules(db, product!.id)).toHaveLength(2);
  });

  it("同一 code 重复写入是更新而非新增(幂等)", async () => {
    await upsertProduct(db, sampleProduct);
    await upsertProduct(db, sampleProduct);
    await upsertProduct(db, sampleProduct);

    expect(await listProducts(db)).toHaveLength(1);
    expect(await getPriceRules(db, (await getProductByCode(db, "SKU-001"))!.id)).toHaveLength(2);
  });

  it("重复写入时字段被更新为新值", async () => {
    await upsertProduct(db, sampleProduct);
    await upsertProduct(db, { ...sampleProduct, name: "陶瓷马克杯(改版)" });

    expect(await getProductByCode(db, "SKU-001")).toMatchObject({ name: "陶瓷马克杯(改版)" });
    expect(await listProducts(db)).toHaveLength(1);
  });

  it("价格规则按产品整组替换,不残留旧档位", async () => {
    await upsertProduct(db, sampleProduct);
    await upsertProduct(db, {
      ...sampleProduct,
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 800, currency: "CNY", moq: null }],
    });

    const rules = await getPriceRules(db, (await getProductByCode(db, "SKU-001"))!.id);
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ unitPriceMinor: 800 });
  });

  it("规则非法时整条产品写入被拒绝,且不留半截数据", async () => {
    const result = await upsertProduct(db, {
      ...sampleProduct,
      priceRules: [
        { minQty: 1, maxQty: 100, unitPriceMinor: 500, currency: "CNY", moq: null },
        { minQty: 50, maxQty: 200, unitPriceMinor: 400, currency: "CNY", moq: null },
      ],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join()).toMatch(/重叠/);
    expect(await getProductByCode(db, "SKU-001")).toBeUndefined();
  });

  it("缺少必填字段被拒绝", async () => {
    const result = await upsertProduct(db, { ...sampleProduct, code: "", name: "" });
    expect(result.ok).toBe(false);
  });
});

describe("quoteForProduct — 报价查库路径(FR1 / FR4)", () => {
  it("按产品编码与数量给出规则内报价", async () => {
    await upsertProduct(db, sampleProduct);
    const r = await quoteForProduct(db, "SKU-001", 150);
    expect(r).toMatchObject({ status: "ok", unitPriceMinor: 900, totalMinor: 135000 });
  });

  it("产品不存在 → product_not_found,不猜价(AC3)", async () => {
    expect(await quoteForProduct(db, "SKU-NOPE", 10)).toMatchObject({ status: "product_not_found" });
  });

  it("产品存在但无价格规则 → no_rule", async () => {
    await upsertProduct(db, { ...sampleProduct, priceRules: [] });
    expect(await quoteForProduct(db, "SKU-001", 10)).toMatchObject({ status: "no_rule" });
  });

  it("后台改价后,下一次报价立刻用新价(FR4 / AC8)", async () => {
    await upsertProduct(db, sampleProduct);
    expect(await quoteForProduct(db, "SKU-001", 150)).toMatchObject({ unitPriceMinor: 900 });

    // 模拟运营在后台改价——没有任何缓存失效调用
    await upsertProduct(db, {
      ...sampleProduct,
      priceRules: [
        { minQty: 1, maxQty: 99, unitPriceMinor: 1200, currency: "CNY", moq: 10 },
        { minQty: 100, maxQty: null, unitPriceMinor: 777, currency: "CNY", moq: 10 },
      ],
    });

    expect(await quoteForProduct(db, "SKU-001", 150)).toMatchObject({ unitPriceMinor: 777 });
  });
});

describe("searchProductsByKeyword — 产品检索(FR5.5)", () => {
  beforeEach(async () => {
    await upsertProduct(db, sampleProduct);
    await upsertProduct(db, {
      code: "SKU-002",
      name: "不锈钢保温杯",
      description: "双层真空,24 小时保温",
      spec: "500ml",
      imageUrl: null,
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 3500, currency: "CNY", moq: 1 }],
    });
  });

  it("按名称关键词命中", async () => {
    const hits = await searchProductsByKeyword(db, "马克杯");
    expect(hits.map((p) => p.code)).toEqual(["SKU-001"]);
  });

  it("removes Chinese conversational suffixes and category wrappers before searching", async () => {
    expect((await searchProductsByKeyword(db, "马克杯多少钱啊")).map((p) => p.code)).toEqual(["SKU-001"]);
    expect((await searchProductsByKeyword(db, "你们有杯子类商品吗")).map((p) => p.code)).toContain("SKU-001");
  });

  it("按描述关键词命中", async () => {
    expect((await searchProductsByKeyword(db, "保温")).map((p) => p.code)).toEqual(["SKU-002"]);
  });

  it("按产品编码命中", async () => {
    expect((await searchProductsByKeyword(db, "SKU-002")).map((p) => p.code)).toEqual(["SKU-002"]);
  });

  it("无命中时返回空数组,不抛错", async () => {
    expect(await searchProductsByKeyword(db, "完全不相干的东西")).toEqual([]);
  });

  it("检索结果条数受限,避免塞爆模型上下文", async () => {
    for (let i = 0; i < 50; i++) {
      await upsertProduct(db, {
        code: `BULK-${i}`,
        name: `批量测试杯 ${i}`,
        description: "杯子",
        spec: null,
        imageUrl: null,
        priceRules: [],
      });
    }
    expect((await searchProductsByKeyword(db, "杯")).length).toBeLessThanOrEqual(10);
  });

  it("自然语言检索会匹配排序靠后的产品", async () => {
    for (let i = 0; i < 12; i += 1) {
      await upsertProduct(db, { code: `AAA-${i}`, name: `Other ${i}`, priceRules: [] });
    }
    await upsertProduct(db, { code: "VIP5", name: "VIP", priceRules: [] });

    expect((await searchProductsByKeyword(db, "VIP这个多少钱")).map((product) => product.code)).toEqual(["VIP5"]);
  });

  it("matches a full product name in an English price question", async () => {
    await upsertProduct(db, { code: "RC10", name: "Retatrutide 5mg+Cagrilintide 5mg", priceRules: [] });
    await upsertProduct(db, { code: "RT5", name: "Retatrutide", priceRules: [] });
    await upsertProduct(db, { code: "CGL5", name: "Cagrilintide", priceRules: [] });

    expect((await searchProductsByKeyword(db, "What is the price of Retatrutide 5mg+Cagrilintide 5mg?")).map((product) => product.code))
      .toEqual(["RC10"]);
  });

  it("matches a description embedded in a natural-language question", async () => {
    await upsertProduct(db, { code: "AP10", name: "Adipotide", description: "healing medicine", priceRules: [] });
    expect((await searchProductsByKeyword(db, "What about that healing medicine?")).map((p) => p.code)).toEqual(["AP10"]);
  });

  it("collects every description match for a natural-language category query when given the catalog-sized limit", async () => {
    for (let i = 0; i < 12; i += 1) {
      await upsertProduct(db, {
        code: `WM-${String(i).padStart(2, "0")}`,
        name: `体重管理产品 ${i}`,
        description: i === 0 ? "体重管理" : "用于体重管理方向",
        priceRules: [],
      });
    }

    const hits = await searchProductsByKeyword(db, "请问你们有没有体重管理类的商品？", 50, { categorySearch: true });
    expect(hits.filter((product) => product.code.startsWith("WM-"))).toHaveLength(12);
  });

  it("removes English category-browse wrappers before matching descriptions", async () => {
    await upsertProduct(db, { code: "SPORT-A", name: "Sports A", description: "sports nutrition formula", priceRules: [] });
    await upsertProduct(db, { code: "SPORT-B", name: "Sports B", description: "sports nutrition supplement", priceRules: [] });

    const hits = await searchProductsByKeyword(db, "What sports nutrition products do you have?", 20, { categorySearch: true });
    expect(hits.map((product) => product.code)).toEqual(expect.arrayContaining(["SPORT-A", "SPORT-B"]));
  });

  it("diversifies semantic results by product family before applying the limit", async () => {
    for (let i = 0; i < 12; i += 1) {
      await upsertProduct(db, {
        code: `CROWD-${String(i).padStart(2, "0")}`,
        name: "Crowded Family",
        description: "category description",
        spec: `${i}mg`,
        priceRules: [],
      });
    }
    await upsertProduct(db, { code: "SECOND", name: "Second Family", description: "category description", priceRules: [] });
    await upsertProduct(db, { code: "THIRD", name: "Third Family", description: "category description", priceRules: [] });
    const products = await listProducts(db);
    const crowded = products.filter((product) => product.name === "Crowded Family");
    const second = products.find((product) => product.code === "SECOND")!;
    const third = products.find((product) => product.code === "THIRD")!;
    const index = {
      searchProduct: async () => [...crowded, second, third].map((product, position) => ({
        productId: product.id,
        distance: position,
      })),
    } as unknown as AsyncSemanticIndex;

    expect((await searchProductsBySemantic(db, [1], index, 3)).map((product) => product.name))
      .toEqual(["Crowded Family", "Second Family", "Third Family"]);
  });

  it("expands a direct description hit to punctuation-equivalent family specifications", async () => {
    await upsertProduct(db, {
      code: "LC600",
      name: "L Carnitine",
      description: "左旋肉碱注射液",
      spec: "600mg/10ml",
      priceRules: [],
    });
    await upsertProduct(db, {
      code: "LC500",
      name: "L-Carnitine",
      description: "L-Carnitine",
      spec: "500mg*10vials",
      priceRules: [],
    });
    await upsertProduct(db, {
      code: "LC1000",
      name: "L-Carnitine",
      description: "L-Carnitine",
      spec: "1000mg*10vials",
      priceRules: [],
    });

    const seed = await getProductByCode(db, "LC600");
    const codes = (await expandProductFamilies(db, [seed!])).map((product) => product.code);
    expect(codes).toEqual(expect.arrayContaining(["LC600", "LC500", "LC1000"]));
  });

});
afterEach(async () => { await dispose(); });
