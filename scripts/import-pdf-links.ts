import fs from "node:fs";
import "dotenv/config";
import { extractPdfLinks } from "../src/admin/documentImport.js";
import { createPostgresDb } from "../src/db/postgres.js";
import { saveDocumentLinks } from "../src/domain/postgres/documentLinks.js";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const db = await createPostgresDb(process.env.DATABASE_URL);
const documentId = Number(process.argv[2]);
const filename = process.argv[3];
if (!Number.isInteger(documentId) || !filename) throw new Error("usage: tsx scripts/import-pdf-links.ts DOCUMENT_ID PDF");
const links = await extractPdfLinks(fs.readFileSync(filename), filename);
await saveDocumentLinks(db, documentId, links);
console.log(`Saved ${links.length} PDF link(s) for document ${documentId}.`);
await db.close();
