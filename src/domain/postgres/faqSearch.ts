/**
 * FAQ semantic search — PostgreSQL edition.
 *
 * The scoring algorithm (character-level TF-IDF cosine with unigrams + bigrams)
 * is pure computation and identical to the SQLite version; only the FAQ fetch
 * is async via pg.
 */
import type { SqlClient } from "../../db/postgres.js";
import { normalizeText, tokenizeForSearch, type ScoredFaq, type SearchOptions } from "../faqSearch.js";

// 纯函数留在上层(它不碰库),但调用方从这里取 FAQ 检索的一切,所以按本目录
// 既有惯例原样转出,避免同一功能有两个 import 路径。
export { similarity } from "../faqSearch.js";

const DEFAULT_THRESHOLD = 0.18;
const RESULT_LIMIT = 3;
const ANSWER_WEIGHT = 0.4;

function termFrequency(tokens: readonly string[]): Map<string, number> {
  const tf = new Map<string, number>();
  for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
  return tf;
}

function buildIdf(documents: readonly string[][]): Map<string, number> {
  const docFreq = new Map<string, number>();
  for (const tokens of documents) {
    for (const token of new Set(tokens)) docFreq.set(token, (docFreq.get(token) ?? 0) + 1);
  }
  const total = documents.length;
  const idf = new Map<string, number>();
  for (const [token, freq] of docFreq) {
    idf.set(token, Math.log((total + 1) / (freq + 0.5)));
  }
  return idf;
}

function weightedVector(tokens: readonly string[], idf: Map<string, number>, fallbackIdf: number): Map<string, number> {
  const vector = new Map<string, number>();
  for (const [token, count] of termFrequency(tokens)) {
    vector.set(token, (1 + Math.log(count)) * (idf.get(token) ?? fallbackIdf));
  }
  return vector;
}

/**
 * IDF 加权余弦相似度。
 *
 * 曾试过「覆盖度」(查询 IDF 信息量被文档覆盖的比例),在本语料上实测更差
 * (83.3% vs 88.9%):它会惩罚查询里那些本就不该出现在标准问法里的口语词。
 */
function cosine(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0, normA = 0, normB = 0;
  for (const [, weight] of a) normA += weight * weight;
  for (const [, weight] of b) normB += weight * weight;
  if (normA === 0 || normB === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const [token, weight] of small) {
    const other = large.get(token);
    if (other !== undefined) dot += weight * other;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

interface FaqRow {
  id: number;
  question: string;
  answer: string;
  status: string;
  product_code: string | null;
  updated_at: number;
}

export async function searchFaqsScored(
  db: SqlClient,
  searchTerms: readonly string[],
  options: SearchOptions = {},
): Promise<ScoredFaq[]> {
  const { threshold = DEFAULT_THRESHOLD, limit = RESULT_LIMIT } = options;
  const terms = searchTerms.map((t) => t.trim()).filter((t) => t.length > 0);
  if (terms.length === 0) return [];

  const rows = (await db.query<FaqRow>(
    "SELECT id, question, answer, status, product_code, updated_at FROM faqs WHERE status = 'active'",
  )).rows;
  if (rows.length === 0) return [];

  const questionTokens = rows.map((faq) => tokenizeForSearch(faq.question));
  const idf = buildIdf(questionTokens);
  const fallbackIdf = Math.log((rows.length + 1) / 0.5);
  const termVectors = terms.map((term) => weightedVector(tokenizeForSearch(term), idf, fallbackIdf));

  const ranked = rows
    .map((faq, index) => {
      const questionVector = weightedVector(questionTokens[index]!, idf, fallbackIdf);
      const answerVector = weightedVector(tokenizeForSearch(faq.answer), idf, fallbackIdf);
      const baseScore = Math.max(
        ...termVectors.map((termVector) =>
          Math.max(cosine(termVector, questionVector), cosine(termVector, answerVector) * ANSWER_WEIGHT),
        ),
      );
      return { id: faq.id, question: faq.question, answer: faq.answer, status: faq.status, productCode: faq.product_code, score: baseScore };
    })
    .filter((faq) => faq.score >= threshold)
    .sort((a, b) => {
      const scoreDelta = b.score - a.score;
      if (Math.abs(scoreDelta) > Number.EPSILON * 10) return scoreDelta;
      return (b as unknown as FaqRow).updated_at - (a as unknown as FaqRow).updated_at || b.id - a.id;
    });

  const seenQuestions = new Set<string>();
  const results: ScoredFaq[] = [];
  for (const { updated_at: _, ...faq } of ranked as Array<typeof ranked[number] & { updated_at?: number }>) {
    const key = normalizeText(faq.question);
    if (seenQuestions.has(key)) continue;
    seenQuestions.add(key);
    results.push(faq as ScoredFaq);
    if (results.length >= limit) break;
  }
  return results;
}
