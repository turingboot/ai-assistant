import type { SqlClient } from "../../db/postgres.js";
import type { EmbeddingProvider } from "../embeddings.js";
import type { Faq } from "../faqs.js";
import type { ScoredFaq } from "../faqSearch.js";
import type { AsyncSemanticIndex } from "./semanticIndex.js";

interface FaqRow {
  id: string;
  question: string;
  answer: string;
  status: "active" | "disabled";
  product_code: string | null;
}

function toFaq(row: FaqRow): Faq & { status: "active" | "disabled"; productCode: string | null } {
  return { id: Number(row.id), question: row.question, answer: row.answer, status: row.status, productCode: row.product_code };
}

export function normalizeQuestion(question: string): string {
  return question.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

/** Exact write identity; unlike the admin list this must not be paginated. */
export async function getFaqByQuestion(db: SqlClient, question: string): Promise<ReturnType<typeof toFaq> | undefined> {
  const rows = (await db.query<FaqRow>("SELECT id, question, answer, status, product_code FROM faqs ORDER BY updated_at DESC, id DESC")).rows;
  const existing = rows.find((faq) => normalizeQuestion(faq.question) === normalizeQuestion(question));
  return existing ? toFaq(existing) : undefined;
}

export async function upsertFaq(db: SqlClient, input: { id?: number; question: string; answer: string; productCode?: string | null }): Promise<number> {
  const now = Date.now();
  if (input.id !== undefined) {
    await db.query("UPDATE faqs SET question = $1, answer = $2, product_code = $3, updated_at = $4 WHERE id = $5", [input.question, input.answer, input.productCode ?? null, now, input.id]);
    return input.id;
  }
  const existing = await getFaqByQuestion(db, input.question);
  if (existing) {
    await db.query("UPDATE faqs SET question = $1, answer = $2, product_code = $3, updated_at = $4 WHERE id = $5", [input.question, input.answer, input.productCode ?? null, now, existing.id]);
    return Number(existing.id);
  }
  const row = (await db.query<{ id: string }>(`INSERT INTO faqs (question, answer, product_code, created_at, updated_at)
    VALUES ($1, $2, $3, $4, $4) RETURNING id`, [input.question, input.answer, input.productCode ?? null, now])).rows[0]!;
  return Number(row.id);
}

export async function getFaqById(db: SqlClient, id: number): Promise<ReturnType<typeof toFaq> | undefined> {
  const row = (await db.query<FaqRow>(
    "SELECT id, question, answer, status, product_code FROM faqs WHERE id = $1",
    [id],
  )).rows[0];
  return row ? toFaq(row) : undefined;
}

export type FaqAdminStatus = "" | "active" | "disabled";
export type FaqAdminSort = "id" | "question" | "updatedAt";

export async function listFaqsWithStatus(db: SqlClient, options: {
  query?: string;
  limit?: number;
  offset?: number;
  status?: FaqAdminStatus;
  sort?: FaqAdminSort;
  order?: "asc" | "desc";
} = {}): Promise<Array<Faq & { status: "active" | "disabled"; productCode: string | null }>> {
  const query = options.query?.trim() ?? "";
  const status = options.status ?? "";
  const sortColumn = options.sort === "question" ? "LOWER(question)" : options.sort === "updatedAt" ? "updated_at" : "id";
  const order = options.order === "desc" ? "DESC" : "ASC";
  const rows = (await db.query<FaqRow>(`SELECT id, question, answer, status, product_code FROM faqs
    WHERE ($1 = '' OR question ILIKE $2 OR answer ILIKE $2 OR product_code ILIKE $2)
      AND ($3 = '' OR status = $3)
    ORDER BY ${sortColumn} ${order}, id ${order}
    LIMIT $4 OFFSET $5`, [query, `%${query}%`, status, options.limit ?? 10000, options.offset ?? 0])).rows;
  return rows.map(toFaq);
}

export async function countFaqs(db: SqlClient, query = "", status: FaqAdminStatus = ""): Promise<number> {
  const row = (await db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM faqs
    WHERE ($1 = '' OR question ILIKE $2 OR answer ILIKE $2 OR product_code ILIKE $2)
      AND ($3 = '' OR status = $3)`, [query.trim(), `%${query.trim()}%`, status])).rows[0]!;
  return Number(row.count);
}

export async function deleteFaq(db: SqlClient, id: number): Promise<void> {
  await db.query("DELETE FROM faqs WHERE id = $1", [id]);
}

export async function setFaqStatus(db: SqlClient, id: number, status: "active" | "disabled"): Promise<void> {
  await db.query("UPDATE faqs SET status = $1, updated_at = $2 WHERE id = $3", [status, Date.now(), id]);
}

export async function indexFaq(db: SqlClient, faqId: number, provider: EmbeddingProvider, index: AsyncSemanticIndex): Promise<void> {
  const row = (await db.query<{ question: string; status: string }>("SELECT question, status FROM faqs WHERE id = $1", [faqId])).rows[0];
  if (!row || row.status !== "active") {
    await index.removeFaq(faqId);
    return;
  }
  const [embedding] = await provider.embed([row.question]);
  if (!embedding) throw new Error("Embedding API returned no FAQ vector");
  await index.upsertFaq(faqId, embedding);
}

export async function indexActiveFaqs(db: SqlClient, provider: EmbeddingProvider, index: AsyncSemanticIndex): Promise<void> {
  const rows = (await db.query<{ id: string }>("SELECT id FROM faqs WHERE status = 'active' ORDER BY id")).rows;
  for (const row of rows) {
    try { await indexFaq(db, Number(row.id), provider, index); } catch { /* skip individual failures */ }
  }
}

/** Semantic fallback preserves vector rank and never returns disabled FAQs. */
export async function searchFaqsBySemantic(
  db: SqlClient,
  queryEmbedding: readonly number[],
  index: AsyncSemanticIndex,
  limit = 3,
): Promise<ScoredFaq[]> {
  const semanticHits = await index.searchFaq(queryEmbedding, limit);
  if (semanticHits.length === 0) return [];
  const ids = semanticHits.map((hit) => hit.faqId);
  const rows = (await db.query<FaqRow>("SELECT id, question, answer, status, product_code FROM faqs WHERE status = 'active' AND id = ANY($1::bigint[])", [ids])).rows;
  const byId = new Map(rows.map((row) => [Number(row.id), toFaq(row)]));
  return ids.flatMap((id, rank) => {
    const faq = byId.get(id);
    return faq ? [{ ...faq, score: 1 - rank / Math.max(ids.length, 1) }] : [];
  });
}

export { searchFaqsScored as searchFaqs } from "./faqSearch.js";

export type { Faq } from "../faqs.js";

export async function listFaqs(db: SqlClient, options: { limit?: number; offset?: number } = {}): Promise<Array<Faq & { status: "active" | "disabled"; productCode: string | null }>> {
  if (options.limit === undefined) {
    const rows = (await db.query<FaqRow>("SELECT id, question, answer, status, product_code FROM faqs ORDER BY id")).rows;
    return rows.map(toFaq);
  }
  const rows = (await db.query<FaqRow>("SELECT id, question, answer, status, product_code FROM faqs ORDER BY id LIMIT $1 OFFSET $2",
    [options.limit, options.offset ?? 0])).rows;
  return rows.map(toFaq);
}
