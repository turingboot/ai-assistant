import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db/database.js";
import { upsertProduct, getProductByCode, syncProductDescriptionByName } from "../../src/domain/postgres/products.js";
import { createPostgresTestDatabase } from "../helpers/postgres.js";

describe("product description synchronization", () => {
  let db: Database; let dispose: () => Promise<void>;
  beforeEach(async () => { const fixture = await createPostgresTestDatabase(); db = fixture.db; dispose = fixture.dispose; });
  afterEach(async () => { await dispose(); });

  it("inherits one description for another SKU with the same normalized product name", async () => {
    await upsertProduct(db, { code: "A", name: " Product   One ", description: "authoritative", priceRules: [] });
    await upsertProduct(db, { code: "B", name: "Product One", description: null, priceRules: [] });
    expect((await getProductByCode(db, "B"))?.description).toBe("authoritative");
  });

  it("does not overwrite an imported description with an empty value", async () => {
    await upsertProduct(db, { code: "A", name: "Product", description: "keep", priceRules: [] });
    await upsertProduct(db, { code: "A", name: "Product", description: null, priceRules: [] });
    expect((await getProductByCode(db, "A"))?.description).toBe("keep");
  });

  it("synchronizes manually supplied text across normalized same-name SKUs", async () => {
    await upsertProduct(db, { code: "A", name: "Product One", priceRules: [] });
    await upsertProduct(db, { code: "B", name: " Product  One ", priceRules: [] });
    await syncProductDescriptionByName(db, "Product One", "manual");
    expect((await getProductByCode(db, "A"))?.description).toBe("manual");
    expect((await getProductByCode(db, "B"))?.description).toBe("manual");
  });
});
