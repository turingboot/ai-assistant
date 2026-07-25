import Database from "better-sqlite3";
import { writeFileSync } from "fs";

const db = new Database("data/app.sqlite");
const docs = db.prepare("SELECT id, scope, title, content, status FROM knowledge_documents ORDER BY id").all();
const facts = db.prepare("SELECT id, document_id, fact_type, product_code, product_name, batch_no, field, value, evidence, page_number, confidence, status FROM knowledge_document_facts ORDER BY id").all();
writeFileSync("D:/Temp/knowledge_data.json", JSON.stringify({ docs, facts }, null, 2), "utf-8");
console.log(`dumped ${docs.length} docs + ${facts.length} facts`);
db.close();
