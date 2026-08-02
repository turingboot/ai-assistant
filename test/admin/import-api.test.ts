import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAdminApp } from "../../src/admin/server.js";
import type { Database } from "../../src/db/database.js";
import { createPostgresTestDatabase } from "../helpers/postgres.js";

const password = "admin-pass";
const authorization = `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`;

describe("knowledge import API", () => {
  let db: Database;
  let dispose: () => Promise<void>;

  beforeEach(async () => {
    const fixture = await createPostgresTestDatabase();
    db = fixture.db;
    dispose = fixture.dispose;
  });

  afterEach(async () => { await dispose(); });

  it("imports a text file and returns it in the knowledge list", async () => {
    const app = await createAdminApp({ db, password });
    const body = new FormData();
    body.set("title", "shipping policy");
    body.set("file", new File(["Shipping is calculated from destination and parcel weight."], "shipping.txt", { type: "text/plain" }));

    const upload = await app.request("/admin/api/imports", { method: "POST", headers: { authorization }, body });
    expect(upload.status).toBe(200);
    await expect(upload.json()).resolves.toMatchObject({ type: "knowledge" });

    const list = await app.request("/admin/api/imports", { headers: { authorization } });
    expect(list.status).toBe(200);
    await expect(list.json()).resolves.toMatchObject({ documents: [expect.objectContaining({ title: "shipping policy", status: "active" })] });
  });

  it("redirects the retired product knowledge page and no longer accepts uploads there", async () => {
    const app = await createAdminApp({ db, password });

    const page = await app.request("/admin/products/knowledge", { headers: { authorization }, redirect: "manual" });
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe("/admin/import");

    const upload = await app.request("/admin/products/knowledge", {
      method: "POST",
      headers: { authorization },
      body: new FormData(),
    });
    expect(upload.status).toBe(404);
  });
});
