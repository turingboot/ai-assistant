import { beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/client.js";
import { applyPriceReviewBatch, createPriceReviewBatch, getPriceReviewBatch } from "../../src/domain/priceReview.js";
import { quoteForProduct, upsertProduct } from "../../src/domain/products.js";
import { extractPricesFromText } from "../../src/admin/documentImport.js";

let db: Db;

beforeEach(() => {
  db = createDb(":memory:");
  upsertProduct(db, { code: "CUP-500", name: "保温杯", priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 1500, currency: "USD", moq: null }] });
});

describe("文档价格待确认", () => {
  it("只有唯一匹配产品的完整价格行才能确认并立即用于报价", () => {
    const batchId = createPriceReviewBatch(db, "catalog.pdf", [
      { productCode: "CUP-500", minQty: 1, maxQty: 99, unitPriceMinor: 1200, currency: "USD", moq: null },
      { productCode: "CUP-500", minQty: 100, maxQty: null, unitPriceMinor: 900, currency: "USD", moq: null },
    ]);
    expect(getPriceReviewBatch(db, batchId)?.candidates.map((candidate) => candidate.status)).toEqual(["ready", "ready"]);
    expect(applyPriceReviewBatch(db, batchId)).toEqual({ ok: true });
    expect(quoteForProduct(db, "CUP-500", 100)).toMatchObject({ status: "ok", unitPriceMinor: 900 });
  });

  it("未知 SKU 不会被确认，更不会生成报价规则", () => {
    const batchId = createPriceReviewBatch(db, "catalog.pdf", [{ productCode: "UNKNOWN", minQty: 1, maxQty: null, unitPriceMinor: 1200, currency: "USD", moq: null }]);
    expect(getPriceReviewBatch(db, batchId)?.candidates[0]).toMatchObject({ status: "needs_product" });
    expect(applyPriceReviewBatch(db, batchId).ok).toBe(false);
    expect(quoteForProduct(db, "UNKNOWN", 1)).toMatchObject({ status: "product_not_found" });
  });
});

describe("文本报价表提取", () => {
  it("在 SKU 上下文中提取完整的数量档位与币种", () => {
    const prices = extractPricesFromText("SKU: CUP-500\n1-99 件: 12 USD\n100 件以上: 9 USD");
    expect(prices).toEqual([
      { productCode: "CUP-500", minQty: 1, maxQty: 99, unitPriceMinor: 1200, currency: "USD", moq: null },
      { productCode: "CUP-500", minQty: 100, maxQty: null, unitPriceMinor: 900, currency: "USD", moq: null },
    ]);
  });
});
