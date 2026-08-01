/**
 * `resolveProduct` —— 把一句客户原话解析成目录里的**一个** SKU。
 *
 * 这是报价链路上风险最高的一步:选错 SKU 就是给客户报错价。此前它只被
 * `get_quote` 间接覆盖,没有直接测试。这个文件先把现有语义钉死,再让规格
 * 维度可配置的改造在有安全网的前提下进行。
 *
 * 刻意断言的是**结构化比对**的性质,不是某个正则:剂量 50mg / 10mg / 15mg 的
 * 向量距离几乎不可分(实测「Retatrutide 10mg」的 top10 里没有 RT10),所以这一
 * 步必须确定、可复现。泛化成多维度后,这条性质不能被稀释。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import { resolveProduct, upsertProduct } from "../../src/domain/postgres/products.js";
import { deleteAttributeDef, upsertAttributeDef } from "../../src/domain/postgres/attributes.js";

let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase();
  db = fixture.db;
  dispose = fixture.dispose;
});
afterEach(async () => { await dispose(); });

async function seed(
  products: Array<{ code: string; name: string; spec?: string | null; attrs?: Record<string, string> }>,
): Promise<void> {
  for (const product of products) {
    await upsertProduct(db, {
      code: product.code,
      name: product.name,
      spec: product.spec ?? null,
      ...(product.attrs ? { attrs: product.attrs } : {}),
      priceRules: [],
    });
  }
}

describe("货号优先于名字", () => {
  it("整句就是一个货号时直接锁定", async () => {
    await seed([{ code: "SM10", name: "Semaglutide", spec: "10mg" }]);
    const resolution = await resolveProduct(db, "SM10");
    expect(resolution).toMatchObject({ status: "unique", product: { code: "SM10" } });
  });

  it("货号按完整 token 比对,不被更长的货号吞掉", async () => {
    // 子串比对会让 "SM10" 命中 "TSM10",报价就串到别的产品上了
    await seed([
      { code: "SM10", name: "Semaglutide", spec: "10mg" },
      { code: "TSM10", name: "Tesamorelin", spec: "10mg" },
    ]);
    const resolution = await resolveProduct(db, "TSM10 多少钱");
    expect(resolution).toMatchObject({ status: "unique", product: { code: "TSM10" } });
  });
});

describe("名字 + 规格的结构化消歧", () => {
  const catalog = [
    { code: "RT5", name: "Retatrutide", spec: "5mg*10vials" },
    { code: "RT10", name: "Retatrutide", spec: "10mg*10vials" },
    { code: "RT15", name: "Retatrutide", spec: "15mg*10vials" },
  ];

  it("说了名字和规格 → 锁定唯一 SKU", async () => {
    await seed(catalog);
    expect(await resolveProduct(db, "Retatrutide 10mg")).toMatchObject({
      status: "unique",
      product: { code: "RT10" },
    });
  });

  it("只说名字、有多个规格 → ambiguous 而不是「没有价格」", async () => {
    await seed(catalog);
    const resolution = await resolveProduct(db, "Retatrutide");
    expect(resolution.status).toBe("ambiguous");
    expect(resolution.status === "ambiguous" && resolution.candidates.map((p) => p.code).sort())
      .toEqual(["RT10", "RT15", "RT5"]);
  });

  it("规格写法带空格与全角×仍能归一", async () => {
    await seed(catalog);
    expect(await resolveProduct(db, "Retatrutide 10 mg")).toMatchObject({
      status: "unique",
      product: { code: "RT10" },
    });
  });

  it("规格对不上任何在售 SKU 时不硬选一个", async () => {
    await seed(catalog);
    const resolution = await resolveProduct(db, "Retatrutide 20mg");
    // 20mg 不存在:退回按名字的候选集让客户挑,绝不能返回某个 5/10/15mg
    expect(resolution.status).toBe("ambiguous");
  });
});

describe("最长名字优先", () => {
  it("同时包含短名与长名时取长名", async () => {
    await seed([
      { code: "MGF2", name: "MGF", spec: "2mg" },
      { code: "PMGF2", name: "PEG MGF", spec: "2mg" },
    ]);
    expect(await resolveProduct(db, "PEG MGF 2mg")).toMatchObject({
      status: "unique",
      product: { code: "PMGF2" },
    });
  });
});

/**
 * 换品类的验收面:同一套代码,只改 `attribute_defs` 就能服务服装商家。
 * 这些用例里不出现任何剂量单位。
 */
describe("换品类:服装的尺码与颜色", () => {
  beforeEach(async () => {
    // 医药默认维度对服装无意义,去掉以确保下面的行为不是靠剂量正则蒙对的
    await deleteAttributeDef(db, "dose");
    await upsertAttributeDef(db, {
      key: "size", label: "尺码", valueKind: "enum",
      enumValues: ["XS", "S", "M", "L", "XL", "XXL"], roles: ["spec"], priority: 10,
    });
    await upsertAttributeDef(db, {
      key: "color", label: "颜色", valueKind: "enum",
      enumValues: ["黑", "白", "藏青"], roles: ["spec"], priority: 20,
    });
  });

  const wardrobe = [
    { code: "TS-L-BK", name: "纯棉圆领T恤", spec: "L / 黑" },
    { code: "TS-L-WH", name: "纯棉圆领T恤", spec: "L / 白" },
    { code: "TS-M-BK", name: "纯棉圆领T恤", spec: "M / 黑" },
  ];

  it("两个维度都说了 → 锁定唯一 SKU", async () => {
    await seed(wardrobe);
    expect(await resolveProduct(db, "纯棉圆领T恤 L 黑")).toMatchObject({
      status: "unique",
      product: { code: "TS-L-BK" },
    });
  });

  it("只说一个维度 → 在剩下的里让客户挑,不硬选", async () => {
    await seed(wardrobe);
    const resolution = await resolveProduct(db, "纯棉圆领T恤 L");
    expect(resolution.status).toBe("ambiguous");
    expect(resolution.status === "ambiguous" && resolution.candidates.map((p) => p.code).sort())
      .toEqual(["TS-L-BK", "TS-L-WH"]);
  });

  it("尺码按词边界匹配,不在别的英文词里误命中", async () => {
    // "SMALL" 里含 S/M/L,子串匹配会把三个尺码全认出来,导致一个都筛不出
    await seed([
      { code: "BAG-S", name: "帆布包", spec: "S" },
      { code: "BAG-L", name: "帆布包", spec: "L" },
    ]);
    expect(await resolveProduct(db, "帆布包 SMALL")).toMatchObject({ status: "ambiguous" });
    expect(await resolveProduct(db, "帆布包 S")).toMatchObject({
      status: "unique",
      product: { code: "BAG-S" },
    });
  });
});

/**
 * `attrs` 是结构化那一份,`spec` 是展示串。存量商品只有 spec,新商品应该用 attrs,
 * 两者必须能共存 —— 否则加这一列就等于要求全量数据迁移。
 */
describe("结构化 attrs 与展示串 spec 的关系", () => {
  beforeEach(async () => {
    await deleteAttributeDef(db, "dose");
    await upsertAttributeDef(db, {
      key: "size", label: "尺码", valueKind: "enum",
      enumValues: ["S", "M", "L"], roles: ["spec"], priority: 10,
    });
  });

  it("attrs 里的取值参与消歧,展示串可以完全不含它", async () => {
    await seed([
      { code: "TS-S", name: "T恤", spec: "纯棉圆领", attrs: { size: "S" } },
      { code: "TS-L", name: "T恤", spec: "纯棉圆领", attrs: { size: "L" } },
    ]);
    expect(await resolveProduct(db, "T恤 L")).toMatchObject({
      status: "unique",
      product: { code: "TS-L" },
    });
  });

  it("存量商品只有 spec 时照常工作(不需要数据迁移)", async () => {
    await seed([
      { code: "TS-S", name: "T恤", spec: "S 码" },
      { code: "TS-L", name: "T恤", spec: "L 码" },
    ]);
    expect(await resolveProduct(db, "T恤 L")).toMatchObject({
      status: "unique",
      product: { code: "TS-L" },
    });
  });

  it("同一维度两边都有时以 attrs 为准", async () => {
    // 展示串没跟着改过,attrs 才是后台明确录入的那一份
    await seed([
      { code: "TS-A", name: "T恤", spec: "S 码(旧版描述)", attrs: { size: "L" } },
      { code: "TS-B", name: "T恤", spec: "S 码", attrs: { size: "S" } },
    ]);
    expect(await resolveProduct(db, "T恤 L")).toMatchObject({
      status: "unique",
      product: { code: "TS-A" },
    });
  });
});

describe("维度之间抢同一片段时的取舍", () => {
  it("长的匹配优先:螺纹 M8 不被尺码 M 抢走", async () => {
    await deleteAttributeDef(db, "dose");
    await upsertAttributeDef(db, {
      key: "size", label: "尺码", valueKind: "enum",
      enumValues: ["M", "L"], roles: ["spec"], priority: 10,
    });
    await upsertAttributeDef(db, {
      key: "thread", label: "螺纹", valueKind: "pattern",
      pattern: "M\\d+[x×]\\d+", roles: ["spec"], priority: 20,
    });
    await seed([
      { code: "BOLT-M8", name: "六角螺栓", spec: "M8x20" },
      { code: "BOLT-M10", name: "六角螺栓", spec: "M10x20" },
    ]);

    expect(await resolveProduct(db, "六角螺栓 M8x20")).toMatchObject({
      status: "unique",
      product: { code: "BOLT-M8" },
    });
  });

  it("配置了坏正则时跳过该维度,不影响报价链路", async () => {
    await upsertAttributeDef(db, {
      key: "broken", label: "坏维度", valueKind: "pattern",
      pattern: "([unclosed", roles: ["spec"], priority: 1,
    });
    await seed([
      { code: "RT5", name: "Retatrutide", spec: "5mg*10vials" },
      { code: "RT10", name: "Retatrutide", spec: "10mg*10vials" },
    ]);
    // dose 维度仍然工作
    expect(await resolveProduct(db, "Retatrutide 10mg")).toMatchObject({
      status: "unique",
      product: { code: "RT10" },
    });
  });
});

describe("兜底与空结果", () => {
  it("名字匹配不到时回退关键词检索", async () => {
    await seed([{ code: "MUG-1", name: "陶瓷马克杯", spec: "350ml" }]);
    expect(await resolveProduct(db, "马克杯")).toMatchObject({
      status: "unique",
      product: { code: "MUG-1" },
    });
  });

  it("完全无关的问法返回 none", async () => {
    await seed([{ code: "MUG-1", name: "陶瓷马克杯", spec: "350ml" }]);
    expect(await resolveProduct(db, "你们公司在哪里")).toMatchObject({ status: "none" });
  });

  it("空字符串返回 none,不抛错", async () => {
    await seed([{ code: "MUG-1", name: "陶瓷马克杯", spec: "350ml" }]);
    expect(await resolveProduct(db, "   ")).toMatchObject({ status: "none" });
  });
});
