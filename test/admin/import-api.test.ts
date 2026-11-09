import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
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

  it.each(["doc", "docx"])("imports Word .%s paragraphs and tables as searchable knowledge", async (extension) => {
    const app = await createAdminApp({ db, password });
    const body = new FormData();
    const buffer = await readFile(new URL(`../fixtures/word-import/packaging.${extension}`, import.meta.url));
    body.set("file", new File([new Uint8Array(buffer)], `packaging.${extension}`));
    const upload = await app.request("/admin/api/imports", { method: "POST", headers: { authorization }, body });
    expect(upload.status).toBe(200);
    const result = await upload.json() as { type: string; documentId: number };
    expect(result.type).toBe("knowledge");
    const detail = await app.request(`/admin/api/imports/${result.documentId}`, { headers: { authorization } });
    const { document } = await detail.json() as { document: { content: string; analysis: { sourceType: string } } };
    for (const text of ["普通 vials", "双腔卡式瓶", "10 根一盒", "100 根一盒", "计价尚待确认"]) expect(document.content).toContain(text);
    expect(document.analysis.sourceType).toBe(extension);
    expect((await db.query("SELECT id FROM knowledge_chunks WHERE document_id = $1", [result.documentId])).rowCount).toBeGreaterThan(0);
    expect((await db.query("SELECT id FROM products")).rowCount).toBe(0);
  });

  it.each(["doc", "docx"])("rejects invalid Word .%s without creating a knowledge record", async (extension) => {
    const app = await createAdminApp({ db, password });
    const body = new FormData();
    body.set("file", new File(["not a Word file"], `broken.${extension}`));
    const upload = await app.request("/admin/api/imports", { method: "POST", headers: { authorization }, body });
    expect(upload.status).toBe(400);
    expect(await upload.json()).toMatchObject({ errors: [expect.stringContaining("无法读取 Word")] });
    expect((await db.query("SELECT id FROM knowledge_documents")).rowCount).toBe(0);
  });
});
