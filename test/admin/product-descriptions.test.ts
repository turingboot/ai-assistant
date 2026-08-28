import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db/database.js";
import { ProductDescriptionService } from "../../src/admin/productDescriptions.js";
import { getProductByCode, normalizeProductName, upsertProduct } from "../../src/domain/postgres/products.js";
import { createPostgresTestDatabase } from "../helpers/postgres.js";

describe("admin product descriptions", () => {
  let db: Database; let dispose: () => Promise<void>;
  beforeEach(async () => { const fixture = await createPostgresTestDatabase(); db = fixture.db; dispose = fixture.dispose; });
  afterEach(async () => { await dispose(); });

  function service(calls: { search: number; model: number }) {
    return new ProductDescriptionService({
      db,
      search: { search: async () => { calls.search++; return [{ title: "source", url: "https://example.test", content: "Reliable product information." }]; } },
      modelFor: () => ({ model: {} as never, modelRuntime: { completeSimple: async () => { calls.model++; return { content: [{ type: "text", text: '{"description":"统一描述","features":[],"application":"","notes":"","sourceUrls":["https://example.test"],"confidence":"high"}' }] }; } } as never }),
    });
  }

  async function task(): Promise<number> {
    const row = (await db.query<{ id: string }>("INSERT INTO product_description_tasks (status, created_at) VALUES ('queued', $1) RETURNING id", [Date.now()])).rows[0]!;
    return Number(row.id);
  }

  it("searches and generates once for same-name SKUs", async () => {
    await upsertProduct(db, { code: "A", name: "Product", priceRules: [] });
    await upsertProduct(db, { code: "B", name: "Product", priceRules: [] });
    const calls = { search: 0, model: 0 }; const subject = service(calls); const id = await task();
    await subject.run(id);
    expect(calls).toEqual({ search: 1, model: 1 });
    expect((await getProductByCode(db, "A"))?.description).toBe("统一描述");
    expect((await getProductByCode(db, "B"))?.description).toBe("统一描述");
  });

  it("does not search when same-name descriptions conflict", async () => {
    await upsertProduct(db, { code: "A", name: "Product", description: "one", priceRules: [] });
    await upsertProduct(db, { code: "B", name: "Product", description: "two", priceRules: [] });
    const calls = { search: 0, model: 0 }; const subject = service(calls); await subject.run(await task());
    expect(calls).toEqual({ search: 0, model: 0 });
  });

  it("records an exception when Tavily fails instead of throwing", async () => {
    await upsertProduct(db, { code: "A", name: "Unavailable", priceRules: [] });
    const id = await task();
    const subject = new ProductDescriptionService({
      db,
      search: { search: async () => { throw new Error("timeout"); } },
      modelFor: () => ({ model: {} as never, modelRuntime: {} as never }),
    });
    await expect(subject.run(id)).resolves.toBeUndefined();
    expect((await subject.getTask(id) as { items: Array<{ status: string; exception_reason: string }> }).items[0]).toMatchObject({ status: "exception", exception_reason: "generation failed: timeout" });
  });

  it("resumes a partially completed task without duplicating finished items", async () => {
    await upsertProduct(db, { code: "A", name: "Finished", description: "existing", priceRules: [] });
    await upsertProduct(db, { code: "B", name: "Pending", priceRules: [] });
    const id = await task();
    await db.query(`INSERT INTO product_description_task_items
      (task_id, normalized_name, product_name, product_codes, status, description_before, created_at)
      VALUES ($1, $2, 'Finished', '["A"]', 'skipped', '{}', $3)`, [id, normalizeProductName("Finished"), Date.now()]);
    const calls = { search: 0, model: 0 }; const subject = service(calls);

    await subject.run(id);
    await subject.run(id);

    expect(calls).toEqual({ search: 1, model: 1 });
    expect((await subject.getTask(id) as { items: unknown[] }).items).toHaveLength(2);
    expect((await getProductByCode(db, "B"))?.description).toBe("统一描述");
  });

  it("undo restores generated values without overwriting later manual edits", async () => {
    await upsertProduct(db, { code: "A", name: "Product", priceRules: [] });
    const calls = { search: 0, model: 0 }; const subject = service(calls); const id = await task(); await subject.run(id);
    await db.query("UPDATE products SET description = 'manual' WHERE code = 'A'");
    expect(await subject.undo(id)).toEqual({ restored: 0, protected: 1 });
    expect((await getProductByCode(db, "A"))?.description).toBe("manual");
  });
});
