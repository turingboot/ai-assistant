import "dotenv/config";
import { readFile } from "node:fs/promises";
import { createPostgresDb } from "../src/db/postgres.js";
import { extractKnowledgeDocumentText } from "../src/admin/documentImport.js";
import { importKnowledgeDocument } from "../src/domain/postgres/knowledge.js";

const sourceDirectory = `D:/Download/\u684c\u9762/\u6d4b\u8bd5\u6587\u6863`;
const files = ["RET-26032001 COA.pdf", "TRD-26040101 COA.pdf"];
const db = await createPostgresDb(process.env.DATABASE_URL ?? "");

try {
  await db.query("DELETE FROM knowledge_documents");
  for (const filename of files) {
    const buffer = await readFile(`${sourceDirectory}/${filename}`);
    const extracted = await extractKnowledgeDocumentText(buffer, filename);
    if (!extracted.content.startsWith("### 【COA 表头与基本信息】")) {
      throw new Error(`${filename}: supplier template parser did not produce structured COA Markdown`);
    }
    const documentId = await importKnowledgeDocument(db, {
      scope: "general",
      title: filename,
      content: extracted.content,
    });
    const counts = (await db.query<{ data: number; index: number }>(
      `SELECT
         COUNT(*) FILTER (WHERE chunk_kind = 'coa_test_result')::int AS data,
         COUNT(*) FILTER (WHERE chunk_kind = 'coa_index')::int AS index
       FROM knowledge_chunks WHERE document_id = $1`,
      [documentId],
    )).rows[0];
    const chunks = (await db.query<{ content: string }>(
      "SELECT content FROM knowledge_chunks WHERE document_id = $1 AND chunk_kind = 'coa_test_result' ORDER BY chunk_index",
      [documentId],
    )).rows;
    const items = chunks.map((row) => /- 【ITEMS】：([^\n]+)/u.exec(row.content)?.[1] ?? "[missing]").join(" | ");
    console.log(JSON.stringify({ filename, sourceType: extracted.sourceType, counts, items }));
  }
} finally {
  await db.close();
}
