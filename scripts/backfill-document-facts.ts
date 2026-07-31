import "dotenv/config";
import { createPostgresDb } from "../src/db/postgres.js";
import { backfillDocumentAnalyses, refreshQualityDocumentAnalyses } from "../src/domain/postgres/documentFacts.js";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const db = await createPostgresDb(process.env.DATABASE_URL);
const count = await backfillDocumentAnalyses(db);
const refreshed = process.argv.includes("--refresh-quality") ? await refreshQualityDocumentAnalyses(db) : 0;
console.log(`Backfilled analysis for ${count} document(s); refreshed ${refreshed} quality document(s).`);
await db.close();
