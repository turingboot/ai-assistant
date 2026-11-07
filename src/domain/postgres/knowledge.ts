import type { PostgresDatabase, SqlClient } from "../../db/postgres.js";
import { listAttributeDefs } from "./attributes.js";
import { recordRetrieval } from "../retrievalMetrics.js";
import { createLogger } from "../../log.js";
import { buildChunks, expandKnowledgeSearchTerms, extractDocumentTags, extractTags, mergeTags, withHplcChunkContext, type HplcChunkIdentity, type IndexQueueEntry, type KnowledgeDocument, type KnowledgeHit, type KnowledgeScope, type KnowledgeSearchResult } from "../knowledge.js";
import { normalizeText } from "../faqSearch.js";

export type { IndexQueueEntry, KnowledgeDocument, KnowledgeHit, KnowledgeScope, KnowledgeSearchResult };
import { tokenizeForSearch } from "../faqSearch.js";
import type { EmbeddingProvider } from "../embeddings.js";
import type { AsyncSemanticIndex } from "./semanticIndex.js";
import type { StoredDocumentAnalysis } from "../documentFacts.js";

export async function importKnowledgeDocument(db: PostgresDatabase, input: { scope: KnowledgeScope; title: string; content: string }): Promise<number> {
  return db.withTransaction((client) => importKnowledgeDocumentWithin(client, input));
}

/** Used by batch imports whose caller owns the transaction. */
export async function importKnowledgeDocumentWithin(client: SqlClient, input: { scope: KnowledgeScope; title: string; content: string }): Promise<number> {
  const title = input.title.trim();
  const content = input.content.trim();
  if (!title || !content) throw new Error("Knowledge title and content are required");
  const now = Date.now();
    const existing = (await client.query<{ id: string }>("SELECT id FROM knowledge_documents WHERE scope = $1 AND title = $2", [input.scope, title])).rows[0];
    const documentId = existing ? Number(existing.id) : Number((await client.query<{ id: string }>(`INSERT INTO knowledge_documents
      (scope, title, content, status, created_at, updated_at) VALUES ($1, $2, $3, 'active', $4, $4) RETURNING id`, [input.scope, title, content, now])).rows[0]!.id);
    if (existing) {
      await client.query("UPDATE knowledge_documents SET content = $1, status = 'active', updated_at = $2 WHERE id = $3", [content, now, documentId]);
      await client.query("DELETE FROM knowledge_chunks WHERE document_id = $1", [documentId]);
    }
    // A scanned PDF carries no extractable text, so buildChunks returns nothing
    // and the document would be unreachable by any query — which would also make
    // the "this report is a scan, a colleague is checking it" path in
    // `retrieve_knowledge` permanently dead, precisely for the documents it
    // exists to handle. Fall back to a title-only chunk so the batch number in
    // the filename still finds it.
    // 商家自配的标签维度与内置抽取器叠加(见 008 迁移)
    const tagDimensions = (await listAttributeDefs(client, "tag")).map((def) => ({ key: def.key, pattern: def.pattern }));
    const chunks = buildChunks(title, content, tagDimensions);
    if (chunks.length === 0) {
      chunks.push({ kind: "text", content: title, tags: [] });
    }
    for (const [index, chunk] of chunks.entries()) {
      const chunkId = Number((await client.query<{ id: string }>(`INSERT INTO knowledge_chunks
        (document_id, chunk_index, chunk_kind, section_key, page_number, content) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [documentId, index, chunk.kind, chunk.sectionKey ?? null, chunk.pageNumber ?? null, chunk.content])).rows[0]!.id);
      for (const term of new Set([...tokenizeForSearch(title), ...tokenizeForSearch(chunk.content)])) {
        await client.query("INSERT INTO knowledge_chunk_terms (chunk_id, term) VALUES ($1, $2) ON CONFLICT DO NOTHING", [chunkId, term]);
      }
      for (const tag of chunk.tags) await client.query("INSERT INTO knowledge_chunk_tags (chunk_id, tag_type, tag_value) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [chunkId, tag.type, tag.value]);
    }
    return documentId;
}

/**
 * Add a confirmed product identity to every HPLC chunk after the report has
 * been linked to a COA. The original document content stays untouched; only
 * the retrieval representation gains the cross-document context.
 */
export async function applyHplcChunkIdentity(
  db: SqlClient,
  documentId: number,
  identity: HplcChunkIdentity,
): Promise<void> {
  const chunks = (await db.query<{ id: string; content: string; page_number: number | null }>(
    "SELECT id, content, page_number FROM knowledge_chunks WHERE document_id = $1 AND chunk_kind = 'hplc_report' ORDER BY chunk_index",
    [documentId],
  )).rows;
  if (chunks.length === 0) return;
  for (const chunk of chunks) {
    const chunkId = Number(chunk.id);
    const content = withHplcChunkContext(chunk.content, identity, chunk.page_number ?? undefined);
    if (content !== chunk.content) {
      await db.query("UPDATE knowledge_chunks SET content = $1 WHERE id = $2", [content, chunkId]);
      await db.query("DELETE FROM knowledge_chunk_terms WHERE chunk_id = $1", [chunkId]);
      for (const term of new Set(tokenizeForSearch(content))) {
        await db.query("INSERT INTO knowledge_chunk_terms (chunk_id, term) VALUES ($1, $2) ON CONFLICT DO NOTHING", [chunkId, term]);
      }
    }
  }
}

export async function deleteKnowledgeDocument(db: SqlClient, documentId: number, index?: AsyncSemanticIndex): Promise<void> {
  if (index) await index.removeByDocument(documentId);
  await db.query("DELETE FROM knowledge_documents WHERE id = $1", [documentId]);
}

export async function indexKnowledgeDocument(db: SqlClient, documentId: number, provider: EmbeddingProvider, index: AsyncSemanticIndex): Promise<void> {
  const chunks = (await db.query<{ id: string; content: string }>("SELECT id, content FROM knowledge_chunks WHERE document_id = $1 ORDER BY chunk_index", [documentId])).rows;
  const embeddings = await provider.embed(chunks.map((chunk) => chunk.content));
  if (embeddings.length !== chunks.length) throw new Error("Embedding count does not match knowledge chunks");
  await index.removeByDocument(documentId);
  for (let position = 0; position < chunks.length; position++) await index.upsert(Number(chunks[position]!.id), embeddings[position]!);
}

export async function listKnowledgeDocuments(db: SqlClient, scope: KnowledgeScope): Promise<KnowledgeDocument[]> {
  const rows = (await db.query<{ id: string; scope: KnowledgeScope; title: string; content: string; status: "active" | "disabled"; updated_at: string }>(
    "SELECT id, scope, title, content, status, updated_at FROM knowledge_documents WHERE scope = $1 ORDER BY updated_at DESC, id DESC", [scope])).rows;
  return rows.map((row) => ({ id: Number(row.id), scope: row.scope, title: row.title, content: row.content, status: row.status, updatedAt: Number(row.updated_at) }));
}

export interface KnowledgeDocumentListItem extends Omit<KnowledgeDocument, "content"> {
  sizeBytes: number;
  analysis: Pick<StoredDocumentAnalysis, "documentType" | "extractionStatus" | "summary"> | null;
  queue: IndexQueueEntry | null;
}

export type KnowledgeAdminStatus = "" | "active" | "disabled" | "needs_review" | "failed" | "indexing";
export type KnowledgeAdminSort = "title" | "updatedAt" | "status";

interface KnowledgeDocumentListRow {
  id: string;
  scope: KnowledgeScope;
  title: string;
  status: "active" | "disabled";
  updated_at: string;
  size_bytes: string;
  document_type: string | null;
  extraction_status: StoredDocumentAnalysis["extractionStatus"] | null;
  summary: string | null;
  retry_count: number | null;
  max_retries: number | null;
  last_error: string | null;
  queue_status: string | null;
}

function knowledgeStatusSql(status: KnowledgeAdminStatus): string {
  if (status === "active" || status === "disabled") return `AND d.status = '${status}'`;
  if (status === "needs_review") return "AND a.extraction_status = 'needs_review'";
  if (status === "failed") return "AND (a.extraction_status = 'failed' OR q.status = 'failed')";
  if (status === "indexing") return "AND q.status IN ('pending', 'indexing')";
  return "";
}

export async function countKnowledgeDocuments(
  db: SqlClient,
  options: { scope: KnowledgeScope; query?: string; status?: KnowledgeAdminStatus },
): Promise<number> {
  const query = options.query?.trim() ?? "";
  const row = (await db.query<{ count: string }>(`SELECT COUNT(*)::text AS count
    FROM knowledge_documents d
    LEFT JOIN knowledge_document_analysis a ON a.document_id = d.id
    LEFT JOIN knowledge_index_queue q ON q.document_id = d.id
    WHERE d.scope = $1 AND ($2 = '' OR d.title ILIKE $3 OR d.content ILIKE $3)
    ${knowledgeStatusSql(options.status ?? "")}`,
  [options.scope, query, `%${query}%`])).rows[0]!;
  return Number(row.count);
}

export async function listKnowledgeDocumentSummaries(db: SqlClient, options: {
  scope: KnowledgeScope;
  query?: string;
  status?: KnowledgeAdminStatus;
  sort?: KnowledgeAdminSort;
  order?: "asc" | "desc";
  limit: number;
  offset: number;
}): Promise<KnowledgeDocumentListItem[]> {
  const query = options.query?.trim() ?? "";
  const sortColumn = options.sort === "title" ? "LOWER(d.title)" : options.sort === "status" ? "d.status" : "d.updated_at";
  const order = options.order === "asc" ? "ASC" : "DESC";
  const rows = (await db.query<KnowledgeDocumentListRow>(`SELECT d.id, d.scope, d.title, d.status, d.updated_at,
      octet_length(d.content)::text AS size_bytes, a.document_type, a.extraction_status, a.summary,
      q.retry_count, q.max_retries, q.last_error, q.status AS queue_status
    FROM knowledge_documents d
    LEFT JOIN knowledge_document_analysis a ON a.document_id = d.id
    LEFT JOIN knowledge_index_queue q ON q.document_id = d.id
    WHERE d.scope = $1 AND ($2 = '' OR d.title ILIKE $3 OR d.content ILIKE $3)
    ${knowledgeStatusSql(options.status ?? "")}
    ORDER BY ${sortColumn} ${order}, d.id ${order} LIMIT $4 OFFSET $5`,
  [options.scope, query, `%${query}%`, options.limit, options.offset])).rows;
  return rows.map((row) => ({
    id: Number(row.id),
    scope: row.scope,
    title: row.title,
    status: row.status,
    updatedAt: Number(row.updated_at),
    sizeBytes: Number(row.size_bytes),
    analysis: row.document_type && row.extraction_status
      ? { documentType: row.document_type, extractionStatus: row.extraction_status, summary: row.summary ?? "" }
      : null,
    queue: row.queue_status
      ? {
          documentId: Number(row.id),
          title: row.title,
          retryCount: row.retry_count ?? 0,
          maxRetries: row.max_retries ?? 0,
          lastError: row.last_error,
          status: row.queue_status,
        }
      : null,
  }));
}

export async function getKnowledgeDocument(db: SqlClient, id: number): Promise<KnowledgeDocument | undefined> {
  const row = (await db.query<{ id: string; scope: KnowledgeScope; title: string; content: string; status: "active" | "disabled"; updated_at: string }>(
    "SELECT id, scope, title, content, status, updated_at FROM knowledge_documents WHERE id = $1",
    [id],
  )).rows[0];
  return row ? { id: Number(row.id), scope: row.scope, title: row.title, content: row.content, status: row.status, updatedAt: Number(row.updated_at) } : undefined;
}

export async function updateKnowledgeDocument(
  db: SqlClient,
  id: number,
  input: { title?: string; status?: "active" | "disabled" },
): Promise<void> {
  const title = input.title?.trim();
  await db.query(`UPDATE knowledge_documents SET
    title = CASE WHEN $1::text IS NULL THEN title ELSE $1 END,
    status = CASE WHEN $2::text IS NULL THEN status ELSE $2 END,
    updated_at = $3 WHERE id = $4`, [title || null, input.status ?? null, Date.now(), id]);
}

export async function setKnowledgeDocumentStatus(db: SqlClient, id: number, status: "active" | "disabled"): Promise<void> {
  await db.query("UPDATE knowledge_documents SET status = $1, updated_at = $2 WHERE id = $3", [status, Date.now(), id]);
}

export async function enqueueDocumentIndex(db: SqlClient, documentId: number, error?: string): Promise<void> {
  const now = Date.now();
  await db.query(`INSERT INTO knowledge_index_queue (document_id, retry_count, max_retries, last_error, next_retry_at, status, created_at, updated_at)
    VALUES ($1, 0, 10, $2, $3, 'pending', $3, $3)
    ON CONFLICT (document_id) DO UPDATE SET retry_count = 0, last_error = EXCLUDED.last_error, next_retry_at = EXCLUDED.next_retry_at, status = 'pending', updated_at = EXCLUDED.updated_at`, [documentId, error ?? null, now]);
}

export async function listIndexQueue(db: SqlClient): Promise<Map<number, IndexQueueEntry>> {
  const rows = (await db.query<{ document_id: string; title: string; retry_count: number; max_retries: number; last_error: string | null; status: string }>(`SELECT q.document_id, COALESCE(d.title, '(deleted)') AS title,
    q.retry_count, q.max_retries, q.last_error, q.status FROM knowledge_index_queue q LEFT JOIN knowledge_documents d ON d.id = q.document_id
    WHERE q.status IN ('pending', 'failed') ORDER BY q.next_retry_at`)).rows;
  return new Map(rows.map((row) => [Number(row.document_id), { documentId: Number(row.document_id), title: row.title, retryCount: row.retry_count, maxRetries: row.max_retries, lastError: row.last_error, status: row.status }]));
}

export async function clearIndexQueueEntry(db: SqlClient, documentId: number): Promise<void> {
  await db.query("DELETE FROM knowledge_index_queue WHERE document_id = $1", [documentId]);
}

const retrievalLog = createLogger(process.env.LOG_LEVEL ?? "info");

export async function retrieveKnowledge(db: SqlClient, searchTerms: readonly string[], scopes: readonly KnowledgeScope[], index?: AsyncSemanticIndex, queryEmbedding?: readonly number[] | readonly (readonly number[])[]): Promise<KnowledgeSearchResult> {
  if (!searchTerms.length || !scopes.length) return { status: "empty", hits: [] };
  const startedAt = Date.now();
  let semanticCandidates = 0;
  // Expand before tokenizing: a Chinese "质检报告" has to reach an English COA
  // document. Dropping this in the PostgreSQL port made cross-lingual quality
  // queries silently return nothing.
  const tokens = [...new Set(expandKnowledgeSearchTerms(searchTerms).flatMap(tokenizeForSearch))];
  const lexical = tokens.length === 0 ? [] : (await db.query<{ chunk_id: string; document_id: string; title: string; content: string; matched: string }>(`SELECT c.id AS chunk_id, d.id AS document_id, d.title, c.content, COUNT(*)::text AS matched
    FROM knowledge_chunk_terms t JOIN knowledge_chunks c ON c.id = t.chunk_id JOIN knowledge_documents d ON d.id = c.document_id
    WHERE d.status = 'active' AND d.scope = ANY($1::text[]) AND t.term = ANY($2::text[]) GROUP BY c.id, d.id, d.title, c.content ORDER BY COUNT(*) DESC, c.id DESC LIMIT 60`, [scopes, tokens])).rows;
  const ids = new Map<number, number>();
  lexical.forEach((row, position) => ids.set(Number(row.chunk_id), Number(row.matched) + 1 / (position + 1)));
  // COA child items are short labels (for example "Asp" or "pH"). Character
  // n-gram recall alone lets sibling items such as "AEEA" or "Phe" outrank
  // the requested block. Add a deterministic exact child-label boost while
  // retaining the generic lexical path for all other knowledge documents.
  const queryWords = [
    ...searchTerms.flatMap((term) => term.match(/[A-Za-z][A-Za-z0-9_-]{1,63}/gu) ?? []).map(normalizeText),
    ...searchTerms.map(normalizeText),
  ].filter((term) => term.length >= 2);
  if (queryWords.length > 0) {
    const structured = (await db.query<{ chunk_id: string; chunk_kind: string; content: string }>(
      `SELECT c.id AS chunk_id, c.chunk_kind, c.content
       FROM knowledge_chunks c JOIN knowledge_documents d ON d.id = c.document_id
       WHERE d.status = 'active' AND d.scope = ANY($1::text[])
         AND c.chunk_kind IN ('coa_test_result', 'coa_header', 'hplc_report')`,
      [scopes],
    )).rows;
    for (const row of structured) {
      if (row.chunk_kind === "hplc_report") {
        const hplcField = /^HPLC field:\s*([a-z0-9_]+)/imu.exec(row.content)?.[1];
        const isOverview = /\bHPLC structured overview\b/iu.test(row.content);
        if (!hplcField && !isOverview) continue;
        const aliases = /(?:^|\n)Aliases:\s*([^\n]+)/iu.exec(row.content)?.[1] ?? "";
        const searchable = `${hplcField ?? ""} ${aliases}`;
        const fieldTokens = new Set(tokenizeForSearch(searchable));
        const matchedAliasTokens = new Set(searchTerms.flatMap(tokenizeForSearch)
          .filter((token) => token.length >= 2 && fieldTokens.has(token)));
        const matchCount = [...matchedAliasTokens].length;
        const normalizedQuery = normalizeText(searchTerms.join(" "));
        const isPeakQuestion = /mainpeak|peakcount|peaknumber|retentiontime|area|height|areapercent|\u4e3b\u5cf0|\u5cf0\u6570|\u5cf0\u6570\u91cf|\u4fdd\u7559\u65f6\u95f4|\u5cf0\u9762\u79ef|\u5cf0\u9ad8/u.test(normalizedQuery);
        const isMainPeakQuestion = /mainpeak|\u4e3b\u5cf0/u.test(normalizedQuery);
        const fieldMatch = hplcField !== undefined && queryWords.some((word) => word === hplcField || word.includes(hplcField));
        if (matchCount >= 2 || fieldMatch || (isOverview && isPeakQuestion)) {
          const overviewBoost = isOverview && isMainPeakQuestion ? 1_500 : isOverview ? 500 : 0;
          const chunkId = Number(row.chunk_id);
          ids.set(chunkId, (ids.get(chunkId) ?? 0) + 5_000 + matchCount * 100 + overviewBoost);
        }
        continue;
      }
      if (row.chunk_kind === "coa_header") {
        const headerField = queryWords.some((word) => ["product", "cas", "batch", "report", "quantity", "mfg", "retest", "conclusion"].includes(word))
          || (queryWords.includes("molecular") && queryWords.includes("formula"));
        if (!headerField) continue;
        const identityMatch = queryWords.some((word) => word.length >= 6 && normalizeText(row.content).includes(word));
        const chunkId = Number(row.chunk_id);
        ids.set(chunkId, (ids.get(chunkId) ?? 0) + 600 + (identityMatch ? 1000 : 0));
        continue;
      }
      const item = /【ITEMS】：([^\n]+)/u.exec(row.content)?.[1]?.trim();
      if (!item) continue;
      const parts = item.split(/\s+-\s+/u).map(normalizeText).filter(Boolean);
      const child = parts.at(-1) ?? "";
      if (!child || !queryWords.some((word) => word === child || word.includes(child))) continue;
      const parent = parts.length > 1 ? parts[0]! : "";
      const parentMatch = !parent || queryWords.some((word) => word === parent || word.includes(parent));
      const identityMatch = queryWords.some((word) => word.length >= 6 && normalizeText(row.content).includes(word));
      const boost = (parentMatch ? 200 : 100) + (identityMatch ? 1000 : 0);
      const chunkId = Number(row.chunk_id);
      ids.set(chunkId, (ids.get(chunkId) ?? 0) + boost);
    }
  }
  if (index && queryEmbedding) {
    const embeddings = Array.isArray(queryEmbedding[0]) ? queryEmbedding as readonly (readonly number[])[] : [queryEmbedding as readonly number[]];
    for (const emb of embeddings) {
      const semanticHits = await index.search(emb, scopes, 60);
      semanticCandidates += semanticHits.length;
      for (const hit of semanticHits) ids.set(hit.chunkId, (ids.get(hit.chunkId) ?? 0) + 1 / (1 + hit.distance));
    }
  }
  const usedSemantic = Boolean(index && queryEmbedding);
  const observe = (result: KnowledgeSearchResult): KnowledgeSearchResult => {
    const sample = {
      status: result.status, durationMs: Date.now() - startedAt, termCount: tokens.length,
      lexicalCandidates: lexical.length, semanticCandidates, hits: result.hits.length, usedSemantic,
    };
    recordRetrieval(sample);
    // 结构化日志是跨重启的那一份:进程内窗口只够看当下
    retrievalLog.debug({ ...sample, scopes }, "knowledge retrieval");
    return result;
  };
  if (!ids.size) return observe({ status: "empty", hits: [] });
  const rows = (await db.query<{ chunk_id: string; document_id: string; title: string; content: string }>(`SELECT c.id AS chunk_id, d.id AS document_id, d.title, c.content FROM knowledge_chunks c JOIN knowledge_documents d ON d.id = c.document_id WHERE c.id = ANY($1::bigint[])`, [[...ids.keys()]])).rows;
  const hits: KnowledgeHit[] = []; const documents = new Set<number>();
  for (const row of rows.sort((a, b) => (ids.get(Number(b.chunk_id)) ?? 0) - (ids.get(Number(a.chunk_id)) ?? 0))) {
    const documentId = Number(row.document_id); if (documents.has(documentId)) continue; documents.add(documentId);
    hits.push({ documentId, chunkId: Number(row.chunk_id), title: row.title, content: row.content, score: ids.get(Number(row.chunk_id)) ?? 0 }); if (hits.length === 3) break;
  }
  return observe({ status: hits.length ? "ok" : "empty", hits });
}

export async function backfillKnowledgeDocumentTags(db: PostgresDatabase): Promise<number> {
  const documents = (await db.query<{ id: number; title: string; content: string }>(
    "SELECT id, title, content FROM knowledge_documents",
  )).rows;
  await db.withTransaction(async (client) => {
    for (const doc of documents) {
      await client.query(
        "DELETE FROM knowledge_chunk_tags WHERE chunk_id IN (SELECT id FROM knowledge_chunks WHERE document_id = $1)",
        [doc.id],
      );
      const chunks = (await client.query<{ id: number; content: string }>(
        "SELECT id, content FROM knowledge_chunks WHERE document_id = $1 ORDER BY chunk_index",
        [doc.id],
      )).rows;
      const docTags = extractDocumentTags(doc.title, doc.content);
      const productTags = docTags.filter((tag) => tag.type === "product");
      const hasSingleProduct = productTags.length === 1;
      for (const chunk of chunks) {
        const tagsForChunk = docTags.filter(
          (tag) => tag.type !== "product" || hasSingleProduct || normalizeText(chunk.content).includes(normalizeText(tag.value)),
        );
        for (const tag of mergeTags(tagsForChunk, extractTags(chunk.content))) {
          await client.query(
            "INSERT INTO knowledge_chunk_tags (chunk_id, tag_type, tag_value) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
            [chunk.id, tag.type, tag.value],
          );
        }
      }
    }
  });
  return documents.length;
}

export async function rebuildCoaKnowledgeChunks(db: PostgresDatabase): Promise<number> {
  const documents = (await db.query<{ scope: KnowledgeScope; title: string; content: string }>(
    "SELECT scope, title, content FROM knowledge_documents WHERE LOWER(title) LIKE '%coa%' OR LOWER(content) LIKE '%certificate of analysis%'",
  )).rows;
  for (const doc of documents) {
    await importKnowledgeDocument(db, doc);
  }
  return documents.length;
}

/** Rebuild existing HPLC reports with stable report/sample context on every chunk. */
export async function rebuildHplcKnowledgeChunks(db: PostgresDatabase): Promise<number> {
  const documents = (await db.query<{ scope: KnowledgeScope; title: string; content: string }>(
    `SELECT scope, title, content FROM knowledge_documents
     WHERE title ILIKE '%hplc%' OR content ILIKE '%hplc%'
        OR content ILIKE '%single injection report%' OR content ILIKE '%chromatogram%'`,
  )).rows;
  for (const document of documents) {
    await importKnowledgeDocument(db, document);
  }
  return documents.length;
}

export async function indexActiveKnowledgeDocuments(
  db: PostgresDatabase,
  provider: EmbeddingProvider,
  index: AsyncSemanticIndex,
): Promise<void> {
  const documents = (await db.query<{ id: number }>(
    "SELECT id FROM knowledge_documents WHERE status = 'active' ORDER BY id",
  )).rows;
  for (const doc of documents) {
    try {
      await indexKnowledgeDocument(db, doc.id, provider, index);
    } catch {
      await enqueueDocumentIndex(db, doc.id);
    }
  }
}

export function startIndexScheduler(
  db: PostgresDatabase,
  provider: EmbeddingProvider,
  index: AsyncSemanticIndex,
  pollIntervalMs = 30_000,
  log?: (msg: string) => void,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const tick = async () => {
    if (stopped) return;
    try {
      const result = await processIndexQueue(db, provider, index);
      if (result.processed > 0 && log) log(`knowledge index: processed ${result.processed}`);
    } catch (err) {
      if (log) log(`index scheduler error: ${String(err)}`);
    }
    if (!stopped) timer = setTimeout(tick, pollIntervalMs);
  };

  timer = setTimeout(tick, pollIntervalMs);
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}

const RETRY_BASE_MS = 30_000;
const RETRY_CAP_MS = 4 * 3_600_000;

export async function processIndexQueue(
  db: PostgresDatabase,
  provider: EmbeddingProvider,
  index: AsyncSemanticIndex,
): Promise<{ processed: number; succeeded: number; failed: number }> {
  const now = Date.now();
  const entries = (await db.query<{ document_id: number; retry_count: number; max_retries: number }>(
    `SELECT document_id, retry_count, max_retries
     FROM knowledge_index_queue
     WHERE status = 'pending' AND next_retry_at <= $1
     ORDER BY next_retry_at LIMIT 20`,
    [now],
  )).rows;

  let succeeded = 0;
  let failed = 0;

  for (const entry of entries) {
    const ts = Date.now();
    await db.query("UPDATE knowledge_index_queue SET status = 'indexing', updated_at = $1 WHERE document_id = $2", [ts, entry.document_id]);
    try {
      await indexKnowledgeDocument(db, entry.document_id, provider, index);
      await db.query("UPDATE knowledge_index_queue SET status = 'done', updated_at = $1 WHERE document_id = $2", [Date.now(), entry.document_id]);
      succeeded++;
    } catch (error) {
      const retryCount = entry.retry_count + 1;
      const maxRetries = entry.max_retries;
      const nextRetry = retryCount >= maxRetries ? 0 : Date.now() + Math.min(RETRY_BASE_MS * Math.pow(2, retryCount), RETRY_CAP_MS);
      const newStatus = retryCount >= maxRetries ? "failed" : "pending";
      const errorMsg = error instanceof Error ? error.message : String(error);
      await db.query(
        "UPDATE knowledge_index_queue SET retry_count = $1, last_error = $2, next_retry_at = $3, status = $4, updated_at = $5 WHERE document_id = $6",
        [retryCount, errorMsg, nextRetry, newStatus, Date.now(), entry.document_id],
      );
      failed++;
    }
  }

  return { processed: entries.length, succeeded, failed };
}
