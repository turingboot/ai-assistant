import "dotenv/config";
import { readFile } from "node:fs/promises";
import { createPostgresDb } from "../src/db/postgres.js";
import { extractKnowledgeDocumentText } from "../src/admin/documentImport.js";
import { importKnowledgeDocument } from "../src/domain/postgres/knowledge.js";

const files = ["RET-26032001 COA.pdf", "TRD-26040101 COA.pdf"];
const sourceDirectory = "D:/Download/桌面/测试文档";
const db = await createPostgresDb(process.env.DATABASE_URL ?? "");
try {
  await db.query("DELETE FROM knowledge_documents");
  for (const filename of files) {
    const extracted = await extractKnowledgeDocumentText(await readFile(`${sourceDirectory}/${filename}`), filename);
    if (!extracted.content.startsWith("### 【COA 表头与基本信息】")) throw new Error(`${filename}: template parser did not produce normalized COA Markdown`);
    const id = await importKnowledgeDocument(db, { scope: "general", title: filename, content: extracted.content });
    const counts = await db.query<{ data: string; index: string }>(`SELECT COUNT(*) FILTER (WHERE chunk_kind = 'coa_test_result')::text AS data,
      COUNT(*) FILTER (WHERE chunk_kind = 'coa_index')::text AS index FROM knowledge_chunks WHERE document_id = $1`, [id]);
    console.log(`${filename}: ${JSON.stringify(counts.rows[0])}`);
    const items = await db.query<{ content: string }>("SELECT content FROM knowledge_chunks WHERE document_id = $1 AND chunk_kind = 'coa_test_result' ORDER BY chunk_index", [id]);
    console.log(items.rows.map((row) => /- 【ITEMS】：([^\n]+)/u.exec(row.content)?.[1]).join(" | "));
  }
} finally { await db.close(); }
