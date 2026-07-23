import { extractPricesFromText } from "../src/admin/documentImport.js";
import { createDb } from "../src/db/client.js";
import { createPriceReviewBatch } from "../src/domain/priceReview.js";

const path = process.argv[2] ?? "data/app.sqlite";
const db = createDb(path);
const documents = db.prepare(`SELECT d.id, d.title
  FROM knowledge_documents d
  JOIN knowledge_document_analysis a ON a.document_id = d.id
  WHERE a.document_type = 'catalog'
  ORDER BY d.id`).all() as Array<{ id: number; title: string }>;

let batches = 0;
let candidates = 0;
for (const document of documents) {
  const filename = `知识库目录：${document.title}`;
  const exists = db.prepare("SELECT 1 FROM price_review_batches WHERE filename = ? LIMIT 1").get(filename);
  if (exists) continue;
  const content = db.prepare("SELECT content FROM knowledge_chunks WHERE document_id = ? ORDER BY chunk_index")
    .all(document.id) as Array<{ content: string }>;
  const prices = extractPricesFromText(content.map((chunk) => chunk.content).join("\n"));
  if (prices.length === 0) continue;
  createPriceReviewBatch(db, filename, prices);
  batches++;
  candidates += prices.length;
}

console.log(`Created ${batches} review batch(es) with ${candidates} price candidate(s).`);
db.close();
