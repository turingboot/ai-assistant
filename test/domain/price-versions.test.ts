import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import { createPriceVersion, getPublishedPriceBySku, getPublishedPrices, publishPriceVersion } from "../../src/domain/postgres/priceVersions.js";
import { getPriceRules, getProductByCode, quoteForProduct } from "../../src/domain/postgres/products.js";

let db: Database;
let dispose: () => Promise<void>;
const item = (price = 1200) => ({ sku: "RET-5", productName: "Retatrutide", specification: "5mg", priceUsdMinor: price, priceTier20Minor: price - 100, priceTier50Minor: price - 200, testReportUrl: "https://example.test/report", sourcePage: 1, sourceRowBbox: [1, 2, 3, 4] as [number, number, number, number], parseConfidence: 0.95 });

beforeEach(async () => { const fixture = await createPostgresTestDatabase(); db = fixture.db; dispose = fixture.dispose; });

describe("published PDF price versions", () => {
  it("draft price never appears in customer lookup", async () => {
    const version = await createPriceVersion(db, { filename: "a.pdf", storagePath: "data/a.pdf", sha256: "a", fileSize: 1 }, "native", [item()], "test");
    expect(await getPublishedPriceBySku(db, "RET-5")).toBeUndefined();
    expect(await publishPriceVersion(db, version.versionId)).toEqual({ ok: true });
    expect(await getPublishedPriceBySku(db, "RET-5")).toMatchObject({ priceUsdMinor: 1200, priceVersionId: version.versionId });
    expect(await getProductByCode(db, "RET-5")).toMatchObject({ testReportUrl: "https://example.test/report" });
  });

  it("a newer published SKU replaces the old published price", async () => {
    const first = await createPriceVersion(db, { filename: "a.pdf", storagePath: "data/a.pdf", sha256: "a", fileSize: 1 }, "native", [item(1200)], "test");
    await publishPriceVersion(db, first.versionId);
    const second = await createPriceVersion(db, { filename: "b.pdf", storagePath: "data/b.pdf", sha256: "b", fileSize: 1 }, "native", [item(1500)], "test");
    expect(await publishPriceVersion(db, second.versionId)).toEqual({ ok: true });
    expect(await getPublishedPriceBySku(db, "RET-5")).toMatchObject({ priceUsdMinor: 1500, priceVersionId: second.versionId });
  });

  it("a new catalog preserves SKUs absent from the replacement PDF", async () => {
    const first = await createPriceVersion(db, { filename: "a.pdf", storagePath: "data/a.pdf", sha256: "a", fileSize: 1 }, "native", [item()], "test");
    expect(await publishPriceVersion(db, first.versionId)).toEqual({ ok: true });
    const second = await createPriceVersion(db, { filename: "b.pdf", storagePath: "data/b.pdf", sha256: "b", fileSize: 1 }, "native", [{ ...item(), sku: "NEW-1" }], "test");
    expect(await publishPriceVersion(db, second.versionId)).toEqual({ ok: true });
    expect(await getPublishedPriceBySku(db, "RET-5")).toMatchObject({ priceVersionId: first.versionId });
    expect(await getPublishedPriceBySku(db, "NEW-1")).toMatchObject({ priceVersionId: second.versionId });
  });

  it("duplicate SKU cannot be published", async () => {
    const version = await createPriceVersion(db, { filename: "a.pdf", storagePath: "data/a.pdf", sha256: "a", fileSize: 1 }, "native", [item(), item()], "test");
    expect((await publishPriceVersion(db, version.versionId)).ok).toBe(false);
  });

  it("matches customer SKU queries across punctuation variants", async () => {
    const version = await createPriceVersion(db, { filename: "a.pdf", storagePath: "data/a.pdf", sha256: "a", fileSize: 1 }, "native", [{ ...item(), sku: "BTL500" }], "test");
    expect(await publishPriceVersion(db, version.versionId)).toEqual({ ok: true });
    expect(await getPublishedPriceBySku(db, "BTL-500")).toMatchObject({ sku: "BTL500", priceUsdMinor: 1200 });
    expect(await getPublishedPrices(db, "btl 500")).toHaveLength(1);
  });

  it("removes PDF extraction whitespace inside SKUs before saving and publishing", async () => {
    const version = await createPriceVersion(db, { filename: "a.pdf", storagePath: "data/a.pdf", sha256: "a", fileSize: 1 }, "native", [{ ...item(), sku: "VIP\n 5" }], "test");

    expect((await db.query("SELECT sku FROM price_version_items WHERE price_version_id = $1", [version.versionId])).rows[0]).toEqual({ sku: "VIP5" });
    expect(await publishPriceVersion(db, version.versionId)).toEqual({ ok: true });
    expect(await getProductByCode(db, "VIP5")).toBeDefined();
  });

  it("single-price PDF rows only publish the 1-19 tier so bulk quantities require human confirmation", async () => {
    const version = await createPriceVersion(db, { filename: "single.pdf", storagePath: "data/single.pdf", sha256: "single", fileSize: 1 }, "native", [{ ...item(6200), sku: "MS10", productName: "不无敌", specification: "10mg*10vials", priceTier20Minor: null, priceTier50Minor: null }], "test");

    expect(await publishPriceVersion(db, version.versionId)).toEqual({ ok: true });

    const product = (await getProductByCode(db, "MS10"))!;
    expect(await getPriceRules(db, product.id)).toEqual([{ minQty: 1, maxQty: 19, unitPriceMinor: 6200, currency: "USD", moq: null }]);
    expect(await quoteForProduct(db, "MS10", 19)).toMatchObject({ status: "ok", unitPriceMinor: 6200 });
    expect(await quoteForProduct(db, "MS10", 20)).toMatchObject({ status: "no_rule", qty: 20 });
  });
});
afterEach(async () => { await dispose(); });
