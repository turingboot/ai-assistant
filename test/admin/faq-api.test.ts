import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAdminApp } from "../../src/admin/server.js";
import type { Database } from "../../src/db/database.js";
import { createPostgresTestDatabase } from "../helpers/postgres.js";

const password = "admin-pass";
const authorization = `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`;

describe("FAQ API", () => {
  let db: Database;
  let dispose: () => Promise<void>;

  beforeEach(async () => {
    const fixture = await createPostgresTestDatabase();
    db = fixture.db;
    dispose = fixture.dispose;
  });

  afterEach(async () => { await dispose(); });

  it("creates a FAQ and returns it from the list API", async () => {
    const app = await createAdminApp({ db, password });
    const create = await app.request("/admin/api/faqs", {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ question: "How do I request a COA?", answer: "Send the product code and batch number." }),
    });
    expect(create.status).toBe(201);

    const list = await app.request("/admin/api/faqs?q=COA", { headers: { authorization } });
    expect(list.status).toBe(200);
    await expect(list.json()).resolves.toMatchObject({ faqs: [expect.objectContaining({ question: "How do I request a COA?", answer: "Send the product code and batch number." })] });
  });
});
