import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import { applyPriceReviewBatch, createPriceReviewBatch, getPriceReviewBatch } from "../../src/domain/postgres/priceReview.js";
import { getProductByCode, listPriceRuleVersions, quoteForProduct, upsertProduct } from "../../src/domain/postgres/products.js";
import { extractPricesFromText } from "../../src/admin/documentImport.js";

let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase(); db = fixture.db; dispose = fixture.dispose;
  await upsertProduct(db, { code: "CUP-500", name: "保温杯", priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 1500, currency: "USD", moq: null }] });
});
afterEach(async () => { await dispose(); });

describe("文档价格待确认", () => {
  it("只有唯一匹配产品的完整价格行才能确认并立即用于报价", async () => {
    const batchId = await createPriceReviewBatch(db, "catalog.pdf", [
      { productCode: "CUP-500", minQty: 1, maxQty: 99, unitPriceMinor: 1200, currency: "USD", moq: null },
      { productCode: "CUP-500", minQty: 100, maxQty: null, unitPriceMinor: 900, currency: "USD", moq: null },
    ]);
    expect((await getPriceReviewBatch(db, batchId))?.candidates.map((candidate) => candidate.status)).toEqual(["ready", "ready"]);
    expect(await applyPriceReviewBatch(db, batchId)).toEqual({ ok: true });
    expect(await quoteForProduct(db, "CUP-500", 100)).toMatchObject({ status: "ok", unitPriceMinor: 900 });
    const versions = await listPriceRuleVersions(db, (await getProductByCode(db, "CUP-500"))!.id);
    expect(versions.filter((version) => version.status === "active")).toEqual(expect.arrayContaining([
      expect.objectContaining({ minQty: 1, maxQty: 99, unitPriceMinor: 1200, source: "document_review" }),
      expect.objectContaining({ minQty: 100, maxQty: null, unitPriceMinor: 900, source: "document_review" }),
    ]));
    expect(versions.some((version) => version.status === "superseded" && version.unitPriceMinor === 1500)).toBe(true);
  });

  it("未知 SKU 不会被确认，更不会生成报价规则", async () => {
    const batchId = await createPriceReviewBatch(db, "catalog.pdf", [{ productCode: "UNKNOWN", minQty: 1, maxQty: null, unitPriceMinor: 1200, currency: "USD", moq: null }]);
    expect((await getPriceReviewBatch(db, batchId))?.candidates[0]).toMatchObject({ status: "needs_product" });
    expect((await applyPriceReviewBatch(db, batchId)).ok).toBe(true);
    expect(await quoteForProduct(db, "UNKNOWN", 1)).toMatchObject({ status: "ok", unitPriceMinor: 1200 });
  });

  it("管理员补充产品后，可直接重新确认原待审价格", async () => {
    const batchId = await createPriceReviewBatch(db, "catalog.pdf", [{ productCode: "RT5", minQty: 1, maxQty: null, unitPriceMinor: 5400, currency: "USD", moq: null }]);
    await upsertProduct(db, { code: "RT5", name: "Retatrutide 5mg", priceRules: [] });
    expect(await applyPriceReviewBatch(db, batchId)).toEqual({ ok: true });
    expect(await quoteForProduct(db, "RT5", 1)).toMatchObject({ status: "ok", unitPriceMinor: 5400 });
  });
});

describe("文本报价表提取", () => {
  it("在 SKU 上下文中提取完整的数量档位与币种", async () => {
    const prices = extractPricesFromText("SKU: CUP-500\n1-99 件: 12 USD\n100 件以上: 9 USD");
    expect(prices).toEqual([
      { productCode: "CUP-500", minQty: 1, maxQty: 99, unitPriceMinor: 1200, currency: "USD", moq: null },
      { productCode: "CUP-500", minQty: 100, maxQty: null, unitPriceMinor: 900, currency: "USD", moq: null },
    ]);
  });

  it("将单价目录行提取为待审核候选，不猜测多档位表格", async () => {
    const prices = extractPricesFromText("RT5 Retatrutide 5mg*10vials $54.00");
    expect(prices).toContainEqual({
      productCode: "RT5",
      productName: "Retatrutide",
      specification: "5mg*10vials",
      minQty: 1,
      maxQty: null,
      unitPriceMinor: 5400,
      currency: "USD",
      moq: null,
    });
  });

  it("识别跨行的目录货号、规格和价格，不把包装数量当成采购数量", async () => {
    const prices = extractPricesFromText("RT5\nRetatrutide\n5mg*10vials $54.00\nRT10 10mg*10vials $88.00\nTR5\nTirzepatide\n5mg*10vials $40.00");
    expect(prices).toEqual([
      { productCode: "RT5", productName: "Retatrutide", specification: "5mg*10vials", minQty: 1, maxQty: null, unitPriceMinor: 5400, currency: "USD", moq: null },
      { productCode: "RT10", productName: "Retatrutide", specification: "10mg*10vials", minQty: 1, maxQty: null, unitPriceMinor: 8800, currency: "USD", moq: null },
      { productCode: "TR5", productName: "Tirzepatide", specification: "5mg*10vials", minQty: 1, maxQty: null, unitPriceMinor: 4000, currency: "USD", moq: null },
    ]);
  });
});
