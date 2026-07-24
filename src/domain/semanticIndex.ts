import { load as loadSqliteVec } from "sqlite-vec";
import type { Db } from "../db/client.js";
import type { KnowledgeScope } from "./knowledge.js";

export interface SemanticHit {
  chunkId: number;
  distance: number;
}

export interface FaqSemanticHit {
  faqId: number;
  distance: number;
}

export interface SemanticIndex {
  upsert(chunkId: number, embedding: readonly number[]): void;
  removeByDocument(documentId: number): void;
  search(queryEmbedding: readonly number[], scopes: readonly KnowledgeScope[], limit: number): SemanticHit[];
  upsertFaq(faqId: number, embedding: readonly number[]): void;
  removeFaq(faqId: number): void;
  searchFaq(queryEmbedding: readonly number[], limit: number): FaqSemanticHit[];
}

interface VectorConfigRow {
  dimension: number;
  model: string;
}

function embeddingBlob(embedding: readonly number[], dimension: number): Buffer {
  if (embedding.length !== dimension || embedding.some((value) => !Number.isFinite(value))) {
    throw new Error(`Embedding must contain exactly ${dimension} finite values`);
  }
  return Buffer.from(new Float32Array(embedding).buffer);
}

/**
 * A local vector backend for a single-shop deployment. Other backends only
 * need to implement SemanticIndex; retrieval code never depends on vec0 SQL.
 */
export class SqliteVecSemanticIndex implements SemanticIndex {
  constructor(private readonly db: Db, private readonly dimension: number, private readonly model = `local-${dimension}`) {
    if (!Number.isInteger(dimension) || dimension <= 0 || dimension > 8192) {
      throw new Error("Embedding dimension must be an integer between 1 and 8192");
    }
    loadSqliteVec(db);
    db.exec(`CREATE TABLE IF NOT EXISTS knowledge_vector_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      dimension INTEGER NOT NULL,
      model TEXT NOT NULL DEFAULT ''
    )`);
    const columns = db.prepare("PRAGMA table_info(knowledge_vector_config)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "model")) {
      db.exec("ALTER TABLE knowledge_vector_config ADD COLUMN model TEXT NOT NULL DEFAULT ''");
    }
    const existing = db.prepare("SELECT dimension, model FROM knowledge_vector_config WHERE id = 1").get() as VectorConfigRow | undefined;
    if (existing && (existing.dimension !== dimension || (existing.model && existing.model !== model))) {
      throw new Error("Embedding model or dimension changed; rebuild the vector index before enabling the new model");
    }
    if (!existing) {
      db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_chunk_vectors USING vec0(embedding float[${dimension}])`);
      db.prepare("INSERT INTO knowledge_vector_config (id, dimension, model) VALUES (1, ?, ?)").run(dimension, model);
    } else if (!existing.model) {
      db.prepare("UPDATE knowledge_vector_config SET model = ? WHERE id = 1").run(model);
    }
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS faq_vectors USING vec0(embedding float[${dimension}])`);
  }

  upsert(chunkId: number, embedding: readonly number[]): void {
    const vector = embeddingBlob(embedding, this.dimension);
    this.db.prepare("DELETE FROM knowledge_chunk_vectors WHERE rowid = ?").run(BigInt(chunkId));
    this.db.prepare("INSERT INTO knowledge_chunk_vectors (rowid, embedding) VALUES (?, ?)").run(BigInt(chunkId), vector);
  }

  removeByDocument(documentId: number): void {
    this.db.prepare(`DELETE FROM knowledge_chunk_vectors
      WHERE rowid IN (SELECT id FROM knowledge_chunks WHERE document_id = ?)`)
      .run(documentId);
  }

  search(queryEmbedding: readonly number[], scopes: readonly KnowledgeScope[], limit: number): SemanticHit[] {
    if (limit <= 0 || scopes.length === 0) return [];
    const vector = embeddingBlob(queryEmbedding, this.dimension);
    const scopeMarks = scopes.map(() => "?").join(",");
    // vec0 must perform KNN before the relational filters, so over-fetch and
    // then apply active/scope filters in SQLite.
    const candidateLimit = Math.max(limit * 12, 60);
    const rows = this.db.prepare(`SELECT v.chunkId, v.distance
      FROM (SELECT rowid AS chunkId, distance FROM knowledge_chunk_vectors
        WHERE embedding MATCH ? ORDER BY distance LIMIT ?) v
      JOIN knowledge_chunks c ON c.id = v.chunkId
      JOIN knowledge_documents d ON d.id = c.document_id
      WHERE d.status = 'active' AND d.scope IN (${scopeMarks})
      ORDER BY v.distance`)
      .all(vector, candidateLimit, ...scopes) as Array<{ chunkId: number; distance: number }>;
    return rows.slice(0, limit);
  }

  upsertFaq(faqId: number, embedding: readonly number[]): void {
    const vector = embeddingBlob(embedding, this.dimension);
    this.db.prepare("DELETE FROM faq_vectors WHERE rowid = ?").run(BigInt(faqId));
    this.db.prepare("INSERT INTO faq_vectors (rowid, embedding) VALUES (?, ?)").run(BigInt(faqId), vector);
  }

  removeFaq(faqId: number): void {
    this.db.prepare("DELETE FROM faq_vectors WHERE rowid = ?").run(BigInt(faqId));
  }

  searchFaq(queryEmbedding: readonly number[], limit: number): FaqSemanticHit[] {
    if (limit <= 0) return [];
    const vector = embeddingBlob(queryEmbedding, this.dimension);
    return this.db.prepare(`SELECT rowid AS faqId, distance FROM faq_vectors
      WHERE embedding MATCH ? ORDER BY distance LIMIT ?`).all(vector, limit) as FaqSemanticHit[];
  }
}
