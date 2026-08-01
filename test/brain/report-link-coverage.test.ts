import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import { createCustomerTools } from "../../src/brain/tools/index.js";
import { upsertProduct } from "../../src/domain/postgres/products.js";

let db: Database;
let dispose: () => Promise<void>;
let appDb: Database;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase(); db = fixture.db; dispose = fixture.dispose;
  appDb = db;
});
afterEach(async () => { await dispose(); });

async function reportLookup(product: string): Promise<string> {
  const tool = createCustomerTools({ db: appDb, waId: "8613800001111" }).find((entry) => entry.name === "lookup_verified_fact");
  if (!tool) throw new Error("Missing report-link tool");
  const result = await tool.execute("call-1", { kind: "report_link", product } as never, undefined, undefined, undefined as never);
  return result.content.map((item) => ("text" in item ? item.text : "")).join("");
}

describe("quality report link coverage", () => {
  it("lists matching product codes when no confirmed report is associated", async () => {
    await upsertProduct(db, { code: "AOD-10", name: "AOD9604", spec: "10mg", priceRules: [] });
    await upsertProduct(db, { code: "AOD-5", name: "AOD9604", spec: "5mg", priceRules: [] });

    const output = await reportLookup("AOD9604");

    expect(output).toContain("AOD-10 (10mg): no confirmed report link");
    expect(output).toContain("AOD-5 (5mg): no confirmed report link");
    expect(output).toContain("Do not automatically escalate");
  });

  it("finds a confirmed report linked to a sibling product code", async () => {
    await upsertProduct(db, { code: "AOD-10", name: "AOD9604", spec: "10mg", priceRules: [] });
    const now = Date.now();
    // better-sqlite3 的 lastInsertRowid 在 PG 上没有对应物,改用 RETURNING
    const documentId = Number((await db.query(`INSERT INTO knowledge_documents
      (scope, title, content, status, created_at, updated_at)
      VALUES ('product', 'AOD-10 report', 'report', 'active', $1, $2) RETURNING id`, [now, now])).rows[0]!.id);
    await db.query(`INSERT INTO knowledge_document_links
      (document_id, page_number, label, url, product_code, product_name, specification, status, created_at, updated_at)
      VALUES ($1, 1, 'COA', 'https://example.com/aod-10.pdf', 'AOD-10', 'AOD9604', '10mg', 'confirmed', $2, $3)`, [documentId, now, now]);

    expect(await reportLookup("AOD9604")).toContain("https://example.com/aod-10.pdf");
  });

  it("uses the published product report link when no document-link record exists", async () => {
    await upsertProduct(db, {
      code: "AOD-10",
      name: "AOD9604",
      spec: "10mg",
      testReportUrl: "https://example.com/aod-10-published.pdf",
      priceRules: [],
    });

    const output = await reportLookup("AOD9604");
    expect(output).toContain("Product code:AOD-10");
    expect(output).toContain("https://example.com/aod-10-published.pdf");
  });
});
