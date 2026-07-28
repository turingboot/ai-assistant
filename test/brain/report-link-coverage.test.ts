import { beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/client.js";
import { createCustomerTools } from "../../src/brain/tools/index.js";
import { upsertProduct } from "../../src/domain/products.js";

let db: Db;

beforeEach(() => {
  db = createDb(":memory:");
});

async function reportLookup(product: string): Promise<string> {
  const tool = createCustomerTools({ db, waId: "8613800001111" }).find((entry) => entry.name === "lookup_verified_fact");
  if (!tool) throw new Error("Missing report-link tool");
  const result = await tool.execute("call-1", { kind: "report_link", product } as never, undefined, undefined, undefined as never);
  return result.content.map((item) => ("text" in item ? item.text : "")).join("");
}

describe("quality report link coverage", () => {
  it("lists matching product codes when no confirmed report is associated", async () => {
    upsertProduct(db, { code: "AOD-10", name: "AOD9604", spec: "10mg", priceRules: [] });
    upsertProduct(db, { code: "AOD-5", name: "AOD9604", spec: "5mg", priceRules: [] });

    const output = await reportLookup("AOD9604");

    expect(output).toContain("AOD-10 (10mg): no confirmed report link");
    expect(output).toContain("AOD-5 (5mg): no confirmed report link");
    expect(output).toContain("Do not automatically escalate");
  });

  it("finds a confirmed report linked to a sibling product code", async () => {
    upsertProduct(db, { code: "AOD-10", name: "AOD9604", spec: "10mg", priceRules: [] });
    const now = Date.now();
    const documentId = Number(db.prepare(`INSERT INTO knowledge_documents
      (scope, title, content, status, created_at, updated_at)
      VALUES ('product', 'AOD-10 report', 'report', 'active', ?, ?)`).run(now, now).lastInsertRowid);
    db.prepare(`INSERT INTO knowledge_document_links
      (document_id, page_number, label, url, product_code, product_name, specification, status, created_at, updated_at)
      VALUES (?, 1, 'COA', 'https://example.com/aod-10.pdf', 'AOD-10', 'AOD9604', '10mg', 'confirmed', ?, ?)`).run(documentId, now, now);

    expect(await reportLookup("AOD9604")).toContain("https://example.com/aod-10.pdf");
  });

  it("uses the published product report link when no document-link record exists", async () => {
    upsertProduct(db, {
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
