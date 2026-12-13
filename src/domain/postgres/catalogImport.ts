import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import type { Database } from "../../db/database.js";

// The optional offline catalog contains SQL. Only execute these exact, reviewed
// bytes. A hash supplied by a file or by its sender would not be a trust anchor.
const approvedSha256 = "cf343ee7c236692b0b57ce7347e8525c74b76f69333839f1dfde882c511484c9";
export const maxCatalogSize = 8 * 1024 * 1024;

export class CatalogError extends Error {}

export function verifyCatalog(archive: Buffer): Buffer {
  const invalid = new CatalogError("资料包无效或与此版本不匹配，请选择配套的 .aicatalog 文件。");
  if (!archive.length || archive.length > maxCatalogSize) throw invalid;
  let content: Buffer;
  try {
    content = gunzipSync(archive, { maxOutputLength: 16 * 1024 * 1024 });
  } catch {
    throw invalid;
  }
  if (createHash("sha256").update(content).digest("hex") !== approvedSha256) throw invalid;
  return content;
}

export interface CatalogCounts {
  products: number;
  prices: number;
  documents: number;
  faqs: number;
}

export type CatalogImportResult =
  | { status: "skipped" }
  | { status: "imported"; counts: CatalogCounts };

export async function importCatalog(db: Database, archive: Buffer): Promise<CatalogImportResult> {
  const sql = verifyCatalog(archive).toString("utf8");
  return db.withTransaction<CatalogImportResult>(async (client) => {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query(`LOCK TABLE public.products, public.price_source_pdfs, public.price_rules,
      public.price_versions, public.current_price_items, public.knowledge_documents, public.faqs
      IN SHARE ROW EXCLUSIVE MODE`);
    // Check under the import lock so a second request sees the first one's committed rows.
    const occupied = (await client.query(`SELECT 1 WHERE EXISTS (SELECT FROM public.products)
      OR EXISTS (SELECT FROM public.price_source_pdfs) OR EXISTS (SELECT FROM public.price_rules)
      OR EXISTS (SELECT FROM public.price_versions) OR EXISTS (SELECT FROM public.current_price_items)
      OR EXISTS (SELECT FROM public.knowledge_documents) OR EXISTS (SELECT FROM public.faqs)`)).rowCount;
    if (occupied) return { status: "skipped" };
    await client.query(sql);
    const counts = (await client.query<CatalogCounts>(`SELECT
      (SELECT count(*)::int FROM public.products) AS products,
      (SELECT count(*)::int FROM public.current_price_items) AS prices,
      (SELECT count(*)::int FROM public.knowledge_documents) AS documents,
      (SELECT count(*)::int FROM public.faqs) AS faqs`)).rows[0]!;
    if (!counts.products || !counts.prices || !counts.documents || !counts.faqs) {
      throw new CatalogError("资料包内容不完整，已回滚。");
    }
    return { status: "imported", counts };
  });
}
