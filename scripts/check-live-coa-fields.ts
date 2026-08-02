import "dotenv/config";
import { Pool } from "pg";
import { createPostgresDb } from "../src/db/postgres.js";
import { createCustomerTools } from "../src/brain/tools/index.js";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

try {
  const documents = await pool.query<{ id: string; title: string; scope: string; status: string }>(
    "SELECT id, title, scope, status FROM knowledge_documents ORDER BY id",
  );
  for (const document of documents.rows) console.log(`DOCUMENT ${document.id}: ${document.title} [${document.scope}/${document.status}]`);

  const headers = await pool.query<{ document_id: string; content: string }>(
    "SELECT document_id, content FROM knowledge_chunks WHERE document_id = 55 AND chunk_kind = 'coa_header' ORDER BY chunk_index",
  );
  for (const header of headers.rows) console.log(`HEADER ${header.document_id}:\n${header.content}`);

  const result = await pool.query<{
    document_id: string;
    fact_type: string;
    field: string;
    value: string;
    batch_no: string | null;
  }>(`SELECT f.document_id, f.fact_type, f.field, f.value, f.batch_no
      FROM knowledge_document_facts f
      WHERE f.document_id = ANY($1::bigint[])
        AND f.fact_type = 'quality_report'
      ORDER BY f.document_id, f.id`, [documents.rows.map((document) => Number(document.id))]);
  for (const row of result.rows) console.log(JSON.stringify(row));

  const db = await createPostgresDb(process.env.DATABASE_URL!);
  try {
    const tools = createCustomerTools({ db, waId: "live-coa-check" });
    const lookup = tools.find((tool) => tool.name === "lookup_verified_fact");
    if (!lookup) throw new Error("lookup_verified_fact is unavailable");
    for (const field of ["Product No.", "Storage"]) {
      const reply = await lookup.execute("live-coa-check", {
        kind: "quality_report",
        product: "Retatrutide",
        batch_no: "RET-26032001",
        field,
      }, undefined, undefined, undefined as never);
      console.log(`LOOKUP ${field}: ${reply.content.map((part) => "text" in part ? part.text : "").join(" ")}`);
    }
  } finally {
    await db.close();
  }
} finally {
  await pool.end();
}
