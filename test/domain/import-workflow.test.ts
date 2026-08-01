import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import { importKnowledgeDocument, retrieveKnowledge, setKnowledgeDocumentStatus } from "../../src/domain/postgres/knowledge.js";
import { searchFaqs, setFaqStatus, upsertFaq } from "../../src/domain/postgres/faqs.js";
import { createPriceVersion, getPriceVersionDiff, getPublishedPriceBySku, publishPriceVersion } from "../../src/domain/postgres/priceVersions.js";
import { listProducts, quoteForProduct, upsertProduct } from "../../src/domain/postgres/products.js";

describe("unified import workflow", () => {
  let db: Database;
  let dispose: () => Promise<void>;

  beforeEach(async () => {
    const fixture = await createPostgresTestDatabase(); db = fixture.db; dispose = fixture.dispose;
  });
  afterEach(async () => { await dispose(); });

  it("keeps a document question and answer in one searchable chunk", async () => {
    const id = await importKnowledgeDocument(db, {
      scope: "general",
      title: "退货政策",
      content: "问题：支持退货吗？\n\n答案：非定制产品支持七天无理由退货。",
    });
    const chunk = (await db.query("SELECT content FROM knowledge_chunks WHERE document_id = $1", [id])).rows[0] as { content: string };
    expect(chunk.content).toContain("支持退货吗");
    expect(chunk.content).toContain("七天无理由退货");
  });

  it("excludes disabled documents and FAQs immediately", async () => {
    const documentId = await importKnowledgeDocument(db, { scope: "general", title: "运费", content: "满 2000 元包邮。" });
    expect((await retrieveKnowledge(db, ["包邮"], ["general"])).hits).toHaveLength(1);
    await setKnowledgeDocumentStatus(db, documentId, "disabled");
    expect((await retrieveKnowledge(db, ["包邮"], ["general"])).hits).toHaveLength(0);

    const faqId = await upsertFaq(db, { question: "支持退货吗", answer: "支持。" });
    // 断言的是「停用后不再被检索到」。原来走 findDirectFaqMatch,但那只存在于
    // 未迁移的 legacy 层、生产不可达;PG 侧 searchFaqs 同样按 status='active'
    // 过滤,覆盖的是同一条性质。
    expect((await searchFaqs(db, ["支持退货吗"]))[0]?.answer).toBe("支持。");
    await setFaqStatus(db, faqId, "disabled");
    expect(await searchFaqs(db, ["支持退货吗"])).toEqual([]);
  });

  it("publishes price changes without deleting SKUs absent from the new file", async () => {
    const item = (sku: string, price: number) => ({
      sku,
      productName: sku,
      specification: "1 pack",
      priceUsdMinor: price,
      priceTier20Minor: null,
      priceTier50Minor: null,
      testReportUrl: null,
      sourcePage: 1,
      sourceRowBbox: [0, 0, 1, 1] as [number, number, number, number],
      parseConfidence: 1,
    });
    const first = await createPriceVersion(db, { filename: "first.pdf", storagePath: "first.pdf", sha256: "a", fileSize: 1 }, "native", [item("A-1", 1000), item("B-1", 2000)], "test");
    expect(await publishPriceVersion(db, first.versionId)).toEqual({ ok: true });
    const second = await createPriceVersion(db, { filename: "second.pdf", storagePath: "second.pdf", sha256: "b", fileSize: 1 }, "native", [item("A-1", 1200)], "test");
    expect(await publishPriceVersion(db, second.versionId)).toEqual({ ok: true });
    expect(await getPublishedPriceBySku(db, "B-1")).toBeDefined();
    expect((await listProducts(db)).map((product) => product.code)).toEqual(["A-1", "B-1"]);
  });

  it("AC2 quotes twenty products across every configured quantity tier", async () => {
    for (let i = 1; i <= 20; i++) {
      const code = `AC2-${i}`;
      const base = i * 100;
      const result = await upsertProduct(db, {
        code,
        name: `Product ${i}`,
        priceRules: [
          { minQty: 1, maxQty: 9, unitPriceMinor: base, currency: "USD", moq: 1 },
          { minQty: 10, maxQty: 49, unitPriceMinor: base - 10, currency: "USD", moq: 10 },
          { minQty: 50, maxQty: null, unitPriceMinor: base - 20, currency: "USD", moq: 50 },
        ],
      });
      expect(result.ok).toBe(true);
      expect(await quoteForProduct(db, code, 1)).toMatchObject({ status: "ok", unitPriceMinor: base });
      expect(await quoteForProduct(db, code, 10)).toMatchObject({ status: "ok", unitPriceMinor: base - 10 });
      expect(await quoteForProduct(db, code, 50)).toMatchObject({ status: "ok", unitPriceMinor: base - 20 });
    }
  });

  it("classifies price review rows as new, unchanged, conflict, or missing", async () => {
    const make = (sku: string, price: number, specification = "1 pack") => ({
      sku,
      productName: sku,
      specification,
      priceUsdMinor: price,
      priceTier20Minor: null,
      priceTier50Minor: null,
      testReportUrl: null,
      sourcePage: 1,
      sourceRowBbox: [0, 0, 1, 1] as [number, number, number, number],
      parseConfidence: 1,
    });
    const first = await createPriceVersion(db, { filename: "base.pdf", storagePath: "base.pdf", sha256: "base", fileSize: 1 }, "native", [make("UNCHANGED", 100), make("CONFLICT", 200), make("MISSING", 300)], "test");
    await publishPriceVersion(db, first.versionId);
    const second = await createPriceVersion(db, { filename: "next.pdf", storagePath: "next.pdf", sha256: "next", fileSize: 1 }, "native", [make("UNCHANGED", 100), make("CONFLICT", 250), make("NEW", 400)], "test");
    const kinds = (await getPriceVersionDiff(db, second.versionId)).map((diff) => [diff.sku, diff.kind]);
    expect(kinds).toEqual(expect.arrayContaining([["UNCHANGED", "unchanged"], ["CONFLICT", "conflict"], ["NEW", "new"], ["MISSING", "missing"]]));
  });
});
