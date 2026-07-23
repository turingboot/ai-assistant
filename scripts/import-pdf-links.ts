import fs from "node:fs";
import { extractPdfLinks } from "../src/admin/documentImport.js";
import { createDb } from "../src/db/client.js";
import { saveDocumentLinks } from "../src/domain/documentLinks.js";

const db = createDb(process.argv[2] ?? "data/app.sqlite");
const documentId = Number(process.argv[3]);
const filename = process.argv[4];
if (!Number.isInteger(documentId) || !filename) throw new Error("usage: tsx scripts/import-pdf-links.ts DB DOCUMENT_ID PDF");
const links = await extractPdfLinks(fs.readFileSync(filename), filename);
saveDocumentLinks(db, documentId, links);
console.log(`Saved ${links.length} PDF link(s) for document ${documentId}.`);
db.close();
