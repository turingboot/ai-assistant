import { extractPricesFromText } from "../src/admin/documentImport.js";
import "dotenv/config";
import { createPostgresDb } from "../src/db/postgres.js";
import { createPriceReviewBatch } from "../src/domain/postgres/priceReview.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const db = await createPostgresDb(databaseUrl);
const documents = (await db.query<{ id: string; title: string }>(`SELECT d.id, d.title
  FROM knowledge_documents d
  JOIN knowledge_document_analysis a ON a.document_id = d.id
  WHERE a.document_type = 'catalog'
  ORDER BY d.id`)).rows;

let batches = 0;
let candidates = 0;
for (const document of documents) {
  const filename = `知识库目录：${document.title}`;
  const exists = await db.query("SELECT 1 FROM price_review_batches WHERE filename = $1 LIMIT 1", [filename]);
  if (exists) continue;
  const content = (await db.query<{ content: string }>("SELECT content FROM knowledge_chunks WHERE document_id = $1 ORDER BY chunk_index", [document.id])).rows;
  const prices = extractPricesFromText(content.map((chunk) => chunk.content).join("\n"));
  if (prices.length === 0) continue;
  await createPriceReviewBatch(db, filename, prices);
  batches++;
  candidates += prices.length;
}

console.log(`Created ${batches} review batch(es) with ${candidates} price candidate(s).`);
await db.close();
