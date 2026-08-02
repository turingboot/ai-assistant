import "dotenv/config";
import { readFile } from "node:fs/promises";
import { createAdminApp } from "../src/admin/server.js";
import { createPostgresDb } from "../src/db/postgres.js";

const sourceDirectory = `D:/Download/\u684c\u9762/\u6d4b\u8bd5\u6587\u6863`;
const files = ["RET-26032001 COA.pdf", "TRD-26040101 COA.pdf"];
const authorization = `Basic ${Buffer.from("admin:admin-pass").toString("base64")}`;
const db = await createPostgresDb(process.env.DATABASE_URL ?? "");

try {
  await db.query("DELETE FROM knowledge_documents");
  const app = await createAdminApp({ db, password: "admin-pass" });
  for (const filename of files) {
    const form = new FormData();
    form.set("title", filename);
    form.set("file", new File([await readFile(`${sourceDirectory}/${filename}`)], filename, { type: "application/pdf" }));
    const response = await app.request("/admin/api/imports", {
      method: "POST",
      headers: { authorization },
      body: form,
    });
    const payload = await response.json() as { type?: string; error?: string };
    if (response.status !== 200 || payload.type !== "knowledge") {
      throw new Error(`${filename}: HTTP ${response.status} ${JSON.stringify(payload)}`);
    }
    const document = (await db.query<{ id: string }>("SELECT id FROM knowledge_documents WHERE title = $1", [filename])).rows[0];
    if (!document) throw new Error(`${filename}: document missing after API upload`);
    const counts = (await db.query<{ data: number; index: number }>(
      `SELECT
         COUNT(*) FILTER (WHERE chunk_kind = 'coa_test_result')::int AS data,
         COUNT(*) FILTER (WHERE chunk_kind = 'coa_index')::int AS index
       FROM knowledge_chunks WHERE document_id = $1`,
      [document.id],
    )).rows[0];
    console.log(JSON.stringify({ filename, status: response.status, type: payload.type, counts }));
  }
} finally {
  await db.close();
}
