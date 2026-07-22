import type { Db } from "../db/client.js";
import { normalizeText, tokenizeForSearch } from "./faqSearch.js";

export type KnowledgeScope = "product" | "faq";

const COARSE_LIMIT = 60;
const RESULT_LIMIT = 3;
const MIN_CONFIDENCE = 0.12;
const RRF_K = 60;

export interface KnowledgeDocument {
  id: number;
  scope: KnowledgeScope;
  title: string;
  content: string;
  status: "active" | "disabled";
  updatedAt: number;
}

export interface KnowledgeHit {
  documentId: number;
  chunkId: number;
  title: string;
  content: string;
  score: number;
}

export interface KnowledgeSearchResult {
  status: "ok" | "low_confidence" | "conflict" | "empty";
  hits: KnowledgeHit[];
  reason?: string;
}

interface ChunkRow {
  chunkId: number;
  documentId: number;
  title: string;
  content: string;
}

function splitLongText(text: string, prefix: string): string[] {
  if (text.length <= 800) return [`${prefix}${text}`.trim()];
  const sentences = text.split(/(?<=[。！？.!?])\s*/u).filter(Boolean);
  const chunks: string[] = [];
  let current = prefix;
  for (const sentence of sentences) {
    if (current.length > prefix.length && current.length + sentence.length > 800) {
      chunks.push(current.trim());
      current = `${prefix}${sentence}`;
    } else {
      current += sentence;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

/** Preserve headings, numbered clauses, and table-like rows before using a size window. */
function buildChunks(content: string): string[] {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const chunks: string[] = [];
  let heading = "";
  let buffer: string[] = [];
  const flush = () => {
    const text = buffer.join("\n").trim();
    if (text) chunks.push(...splitLongText(text, heading ? `${heading}\n` : ""));
    buffer = [];
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    const isHeading = /^#{1,6}\s+|^(?:第[一二三四五六七八九十\d]+[章节条]|\d+(?:\.\d+)*[.、])\s*/u.test(line) || (line.length < 48 && /[:：]$/u.test(line));
    const isTableRow = /(?:SKU|产品编码|货号|型号|价格|单价|数量)/iu.test(line) && /[;|\t]/u.test(line);
    if (isHeading) {
      flush();
      heading = line.replace(/[:：]$/u, "");
    }
    if (isTableRow) {
      flush();
      chunks.push(`${heading ? `${heading}\n` : ""}${line}`);
    } else {
      buffer.push(line);
    }
  }
  flush();
  return chunks.length > 0 ? chunks : [content.trim()];
}

function cosine(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0;
  let left = 0;
  let right = 0;
  for (const value of a.values()) left += value * value;
  for (const value of b.values()) right += value * value;
  if (!left || !right) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const [term, value] of small) dot += value * (large.get(term) ?? 0);
  return dot / Math.sqrt(left * right);
}

function vector(text: string, idf: Map<string, number>, fallback: number): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokenizeForSearch(text)) counts.set(token, (counts.get(token) ?? 0) + 1);
  return new Map([...counts].map(([term, count]) => [term, (1 + Math.log(count)) * (idf.get(term) ?? fallback)]));
}

function rankRrf(target: Map<number, number>, ids: number[]): void {
  ids.forEach((id, index) => target.set(id, (target.get(id) ?? 0) + 1 / (RRF_K + index + 1)));
}

function numbers(text: string): string[] {
  return text.match(/\b\d+(?:\.\d+)?\b/gu) ?? [];
}

export function importKnowledgeDocument(db: Db, input: { scope: KnowledgeScope; title: string; content: string }): number {
  const title = input.title.trim();
  const content = input.content.trim();
  if (!title || !content) throw new Error("资料名称和内容不能为空");
  const now = Date.now();
  const existing = db.prepare("SELECT id FROM knowledge_documents WHERE scope = ? AND title = ?").get(input.scope, title) as { id: number } | undefined;
  const id = existing?.id ?? Number(db.prepare("INSERT INTO knowledge_documents (scope, title, content, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)").run(input.scope, title, content, now, now).lastInsertRowid);
  if (existing) {
    db.prepare("UPDATE knowledge_documents SET content = ?, status = 'active', updated_at = ? WHERE id = ?").run(content, now, id);
    db.prepare("DELETE FROM knowledge_chunks WHERE document_id = ?").run(id);
  }
  const insertChunk = db.prepare("INSERT INTO knowledge_chunks (document_id, chunk_index, content) VALUES (?, ?, ?)");
  const insertTerm = db.prepare("INSERT OR IGNORE INTO knowledge_chunk_terms (chunk_id, term) VALUES (?, ?)");
  buildChunks(content).forEach((chunk, index) => {
    const chunkId = Number(insertChunk.run(id, index, chunk).lastInsertRowid);
    for (const term of new Set(tokenizeForSearch(chunk))) insertTerm.run(chunkId, term);
  });
  return id;
}

export function listKnowledgeDocuments(db: Db, scope: KnowledgeScope): KnowledgeDocument[] {
  return db.prepare("SELECT id, scope, title, content, status, updated_at AS updatedAt FROM knowledge_documents WHERE scope = ? ORDER BY updated_at DESC, id DESC").all(scope) as KnowledgeDocument[];
}

export function setKnowledgeDocumentStatus(db: Db, id: number, status: "active" | "disabled"): void {
  db.prepare("UPDATE knowledge_documents SET status = ?, updated_at = ? WHERE id = ?").run(status, Date.now(), id);
}

/** Inverted-index coarse recall -> multi-route RRF -> TF-IDF fine ranking -> document dedupe. */
export function retrieveKnowledge(db: Db, searchTerms: readonly string[], scopes: KnowledgeScope[]): KnowledgeSearchResult {
  const terms = searchTerms.map((term) => term.trim()).filter(Boolean);
  if (!terms.length || !scopes.length) return { status: "empty", hits: [] };
  const queryTokens = [...new Set(terms.flatMap(tokenizeForSearch))];
  if (!queryTokens.length) return { status: "empty", hits: [] };
  const scopeMarks = scopes.map(() => "?").join(",");
  const termMarks = queryTokens.map(() => "?").join(",");
  const coarse = db.prepare(`SELECT c.id AS chunkId, COUNT(*) AS matched
    FROM knowledge_chunk_terms t JOIN knowledge_chunks c ON c.id = t.chunk_id
    JOIN knowledge_documents d ON d.id = c.document_id
    WHERE d.status = 'active' AND d.scope IN (${scopeMarks}) AND t.term IN (${termMarks})
    GROUP BY c.id ORDER BY matched DESC, c.id DESC LIMIT ?`).all(...scopes, ...queryTokens, COARSE_LIMIT) as Array<{ chunkId: number; matched: number }>;
  if (!coarse.length) return { status: "empty", hits: [] };
  const coarseIds = coarse.map((row) => row.chunkId);
  const idMarks = coarseIds.map(() => "?").join(",");
  const rows = db.prepare(`SELECT c.id AS chunkId, d.id AS documentId, d.title, c.content
    FROM knowledge_chunks c JOIN knowledge_documents d ON d.id = c.document_id WHERE c.id IN (${idMarks})`).all(...coarseIds) as ChunkRow[];
  const rrf = new Map<number, number>();
  rankRrf(rrf, coarseIds);
  const normalizedTerms = terms.map(normalizeText).filter(Boolean);
  const titleRank = [...rows].filter((row) => normalizedTerms.some((term) => normalizeText(row.title).includes(term))).sort((a, b) => a.title.length - b.title.length).map((row) => row.chunkId);
  rankRrf(rrf, titleRank);
  const exactRank = rows.filter((row) => normalizedTerms.some((term) => normalizeText(row.content).includes(term))).map((row) => row.chunkId);
  rankRrf(rrf, exactRank);
  const frequencies = db.prepare(`SELECT term, COUNT(*) AS count FROM knowledge_chunk_terms WHERE term IN (${termMarks}) GROUP BY term`).all(...queryTokens) as Array<{ term: string; count: number }>;
  const total = Number((db.prepare("SELECT COUNT(*) AS count FROM knowledge_chunks").get() as { count: number }).count);
  const idf = new Map(frequencies.map(({ term, count }) => [term, Math.log((total + 1) / (count + 0.5))]));
  const fallback = Math.log((total + 1) / 0.5);
  const queryVectors = terms.map((term) => vector(term, idf, fallback));
  const ranked = rows.map((row) => {
    const body = vector(row.content, idf, fallback);
    const title = vector(row.title, idf, fallback);
    const fine = Math.max(...queryVectors.map((query) => cosine(query, body) * 0.82 + cosine(query, title) * 0.18));
    return { ...row, score: fine + (rrf.get(row.chunkId) ?? 0) * 3 };
  }).sort((a, b) => b.score - a.score || a.chunkId - b.chunkId);
  const hits: KnowledgeHit[] = [];
  const usedDocuments = new Set<number>();
  for (const row of ranked) {
    if (usedDocuments.has(row.documentId)) continue;
    usedDocuments.add(row.documentId);
    hits.push(row);
    if (hits.length === RESULT_LIMIT) break;
  }
  if (!hits.length) return { status: "empty", hits: [] };
  const first = hits[0]!;
  const second = hits[1];
  if (second && first.score - second.score < 0.025 && first.documentId !== second.documentId) {
    const firstNumbers = numbers(first.content);
    const secondNumbers = numbers(second.content);
    if (firstNumbers.length && secondNumbers.length && firstNumbers.join(",") !== secondNumbers.join(",")) {
      return { status: "conflict", hits, reason: "两份资料给出了相近但不一致的数字条件" };
    }
  }
  if (first.score < MIN_CONFIDENCE) return { status: "low_confidence", hits, reason: "资料匹配度不足" };
  return { status: "ok", hits };
}
