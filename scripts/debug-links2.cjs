const Database = require("better-sqlite3");
const db = new Database("data/app.sqlite");
// Get batch 2 candidates and check their names
const cand = db.prepare("SELECT DISTINCT product_code, product_name FROM price_review_candidates WHERE batch_id = 2 ORDER BY product_code LIMIT 30").all();
console.log("Sample candidates:");
for (const c of cand) {
  console.log("  " + c.product_code + " -> " + (c.product_name || "(empty)"));
}
// Get a sample URL
const url = db.prepare("SELECT url FROM knowledge_document_links WHERE document_id = 2 LIMIT 5").all();
console.log("\nSample URLs:");
for (const u of url) console.log("  " + u.url);
db.close();
