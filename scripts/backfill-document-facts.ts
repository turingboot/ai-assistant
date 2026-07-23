import { createDb } from "../src/db/client.js";
import { backfillDocumentAnalyses, refreshQualityDocumentAnalyses } from "../src/domain/documentFacts.js";

const path = process.argv[2] ?? "data/app.sqlite";
const db = createDb(path);
const count = backfillDocumentAnalyses(db);
const refreshed = process.argv.includes("--refresh-quality") ? refreshQualityDocumentAnalyses(db) : 0;
console.log(`Backfilled analysis for ${count} document(s); refreshed ${refreshed} quality document(s).`);
db.close();
