import Database from "better-sqlite3";
import { statSync, unlinkSync, copyFileSync } from "fs";

const src = "data/app.sqlite";
const dst = "scripts/seed.sqlite";

try { unlinkSync(dst); } catch { /* ok */ }

copyFileSync(src, dst);
const db = new Database(dst);

// 删除向量表及其子表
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

// 清理索引队列（服务器启动时重建）
db.exec("DELETE FROM knowledge_index_queue");
db.exec("DELETE FROM knowledge_vector_config");

db.exec("VACUUM");
db.close();

console.log(`Seed DB: ${(statSync(dst).size / 1024).toFixed(1)} KB`);
