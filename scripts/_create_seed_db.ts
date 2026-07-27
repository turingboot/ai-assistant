import Database from "better-sqlite3";
import { statSync, unlinkSync, copyFileSync, readFileSync } from "fs";
import { createHash } from "node:crypto";

const src = "data/app.sqlite";
const dst = "scripts/seed.sqlite";

try { unlinkSync(dst); } catch { /* ok */ }

copyFileSync(src, dst);
const db = new Database(dst);

const vec = [
  "faq_vectors", "faq_vectors_chunks", "faq_vectors_info",
  "faq_vectors_rowids", "faq_vectors_vector_chunks00",
  "knowledge_chunk_vectors", "knowledge_chunk_vectors_chunks",
  "knowledge_chunk_vectors_info", "knowledge_chunk_vectors_rowids",
  "knowledge_chunk_vectors_vector_chunks00",
];

for (const t of vec) {
  try { db.exec(`DROP TABLE IF EXISTS "${t}"`); } catch { /* skip */ }
}

db.exec("DELETE FROM knowledge_index_queue");
db.exec("DELETE FROM knowledge_vector_config");
db.exec("VACUUM");
db.close();

const hash = createHash("md5").update(readFileSync(dst)).digest("hex");
console.log(`Seed DB: ${(statSync(dst).size / 1024).toFixed(0)} KB  MD5: ${hash}`);
