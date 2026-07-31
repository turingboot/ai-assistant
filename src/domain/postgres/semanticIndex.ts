import type { PostgresDatabase } from "../../db/postgres.js";
import type { KnowledgeScope } from "../knowledge.js";
import type { FaqSemanticHit, SemanticHit } from "../semanticIndex.js";

export interface ProductSemanticHit {
  productId: number;
  distance: number;
}

export interface AsyncSemanticIndex {
  upsert(chunkId: number, embedding: readonly number[]): Promise<void>;
  removeByDocument(documentId: number): Promise<void>;
  search(queryEmbedding: readonly number[], scopes: readonly KnowledgeScope[], limit: number): Promise<SemanticHit[]>;
  upsertFaq(faqId: number, embedding: readonly number[]): Promise<void>;
  removeFaq(faqId: number): Promise<void>;
  searchFaq(queryEmbedding: readonly number[], limit: number): Promise<FaqSemanticHit[]>;
  upsertProduct(productId: number, embedding: readonly number[]): Promise<void>;
  removeProduct(productId: number): Promise<void>;
  searchProduct(queryEmbedding: readonly number[], limit: number): Promise<ProductSemanticHit[]>;
}

function vectorLiteral(embedding: readonly number[], dimension: number): string {
  if (embedding.length !== dimension || embedding.some((value) => !Number.isFinite(value))) {
    throw new Error(`Embedding must contain exactly ${dimension} finite values`);
  }
  return `[${embedding.join(",")}]`;
}

export class PgVectorSemanticIndex implements AsyncSemanticIndex {
  private readonly ready: Promise<void>;
  private readonly vectorType: "vector" | "halfvec";
  private readonly l2OperatorClass: "vector_l2_ops" | "halfvec_l2_ops";

  constructor(private readonly db: PostgresDatabase, private readonly dimension: number, private readonly model = `local-${dimension}`) {
    if (!Number.isInteger(dimension) || dimension <= 0 || dimension > 8192) {
      throw new Error("Embedding dimension must be an integer between 1 and 8192");
    }
    // pgvector HNSW accepts vector up to 2,000 dimensions and halfvec up to 4,000.
    // halfvec preserves approximate L2 retrieval while allowing current high-dimensional models.
    this.vectorType = dimension > 2000 ? "halfvec" : "vector";
    this.l2OperatorClass = dimension > 2000 ? "halfvec_l2_ops" : "vector_l2_ops";
    this.ready = this.initialize();
  }

  private async initialize(): Promise<void> {
    await this.db.withTransaction(async (client) => {
      const config = (await client.query<{ dimension: number; model: string }>(
        "SELECT dimension, model FROM knowledge_vector_config WHERE id = 1",
      )).rows[0];
      const configMismatch = Boolean(
        config && (Number(config.dimension) !== this.dimension || (config.model && config.model !== this.model)),
      );

      if (configMismatch) {
        // Seed dumps and local .env often disagree (e.g. seed 2048 vs EMBEDDING_DIMENSION=1536).
        // Drop stored vectors + indexes, then let runtime reindex with the configured model.
        // Old embeddings are not reusable across dimension/model changes.
        console.warn(
          `[semanticIndex] embedding config changed `
          + `(was model=${config!.model} dim=${config!.dimension}, `
          + `now model=${this.model} dim=${this.dimension}); clearing vector tables for rebuild`,
        );
        for (const indexName of [
          "idx_knowledge_chunk_vectors_hnsw_vector",
          "idx_knowledge_chunk_vectors_hnsw_halfvec",
          "idx_faq_vectors_hnsw_vector",
          "idx_faq_vectors_hnsw_halfvec",
          "idx_product_vectors_hnsw_vector",
          "idx_product_vectors_hnsw_halfvec",
        ]) {
          await client.query(`DROP INDEX IF EXISTS ${indexName}`);
        }
        await client.query("TRUNCATE TABLE knowledge_chunk_vectors, faq_vectors, product_vectors");
        await client.query(
          "UPDATE knowledge_vector_config SET dimension = $1, model = $2 WHERE id = 1",
          [this.dimension, this.model],
        );
      } else if (!config) {
        await client.query(
          "INSERT INTO knowledge_vector_config (id, dimension, model) VALUES (1, $1, $2)",
          [this.dimension, this.model],
        );
      }

      // pgvector requires a fixed dimension for a performant HNSW index.
      // When tables still hold rows of another width this cast would fail; rebuild path truncates first.
      await client.query(`ALTER TABLE knowledge_chunk_vectors ALTER COLUMN embedding TYPE ${this.vectorType}(${this.dimension}) USING embedding::${this.vectorType}`);
      await client.query(`ALTER TABLE faq_vectors ALTER COLUMN embedding TYPE ${this.vectorType}(${this.dimension}) USING embedding::${this.vectorType}`);
      await client.query(`ALTER TABLE product_vectors ALTER COLUMN embedding TYPE ${this.vectorType}(${this.dimension}) USING embedding::${this.vectorType}`);
      await client.query(`CREATE INDEX IF NOT EXISTS idx_knowledge_chunk_vectors_hnsw_${this.vectorType} ON knowledge_chunk_vectors USING hnsw (embedding ${this.l2OperatorClass})`);
      await client.query(`CREATE INDEX IF NOT EXISTS idx_faq_vectors_hnsw_${this.vectorType} ON faq_vectors USING hnsw (embedding ${this.l2OperatorClass})`);
      await client.query(`CREATE INDEX IF NOT EXISTS idx_product_vectors_hnsw_${this.vectorType} ON product_vectors USING hnsw (embedding ${this.l2OperatorClass})`);
    });
  }

  async upsert(chunkId: number, embedding: readonly number[]): Promise<void> {
    await this.ready;
    await this.db.query(`INSERT INTO knowledge_chunk_vectors (chunk_id, embedding) VALUES ($1, $2::${this.vectorType})
      ON CONFLICT (chunk_id) DO UPDATE SET embedding = EXCLUDED.embedding`, [chunkId, vectorLiteral(embedding, this.dimension)]);
  }

  async removeByDocument(documentId: number): Promise<void> {
    await this.ready;
    await this.db.query("DELETE FROM knowledge_chunk_vectors WHERE chunk_id IN (SELECT id FROM knowledge_chunks WHERE document_id = $1)", [documentId]);
  }

  async search(queryEmbedding: readonly number[], scopes: readonly KnowledgeScope[], limit: number): Promise<SemanticHit[]> {
    if (limit <= 0 || scopes.length === 0) return [];
    await this.ready;
    const result = await this.db.query<{ chunk_id: string; distance: number }>(`SELECT v.chunk_id, v.embedding <-> $1::${this.vectorType} AS distance
      FROM knowledge_chunk_vectors v
      JOIN knowledge_chunks c ON c.id = v.chunk_id
      JOIN knowledge_documents d ON d.id = c.document_id
      WHERE d.status = 'active' AND d.scope = ANY($2::text[])
      ORDER BY v.embedding <-> $1::${this.vectorType} LIMIT $3`, [vectorLiteral(queryEmbedding, this.dimension), scopes, limit]);
    return result.rows.map((row) => ({ chunkId: Number(row.chunk_id), distance: Number(row.distance) }));
  }

  async upsertFaq(faqId: number, embedding: readonly number[]): Promise<void> {
    await this.ready;
    await this.db.query(`INSERT INTO faq_vectors (faq_id, embedding) VALUES ($1, $2::${this.vectorType})
      ON CONFLICT (faq_id) DO UPDATE SET embedding = EXCLUDED.embedding`, [faqId, vectorLiteral(embedding, this.dimension)]);
  }

  async removeFaq(faqId: number): Promise<void> {
    await this.ready;
    await this.db.query("DELETE FROM faq_vectors WHERE faq_id = $1", [faqId]);
  }

  async searchFaq(queryEmbedding: readonly number[], limit: number): Promise<FaqSemanticHit[]> {
    if (limit <= 0) return [];
    await this.ready;
    const result = await this.db.query<{ faq_id: string; distance: number }>(`SELECT faq_id, embedding <-> $1::${this.vectorType} AS distance
      FROM faq_vectors ORDER BY embedding <-> $1::${this.vectorType} LIMIT $2`, [vectorLiteral(queryEmbedding, this.dimension), limit]);
    return result.rows.map((row) => ({ faqId: Number(row.faq_id), distance: Number(row.distance) }));
  }

  async upsertProduct(productId: number, embedding: readonly number[]): Promise<void> {
    await this.ready;
    await this.db.query(`INSERT INTO product_vectors (product_id, embedding) VALUES ($1, $2::${this.vectorType})
      ON CONFLICT (product_id) DO UPDATE SET embedding = EXCLUDED.embedding`, [productId, vectorLiteral(embedding, this.dimension)]);
  }

  async removeProduct(productId: number): Promise<void> {
    await this.ready;
    await this.db.query("DELETE FROM product_vectors WHERE product_id = $1", [productId]);
  }

  async searchProduct(queryEmbedding: readonly number[], limit: number): Promise<ProductSemanticHit[]> {
    if (limit <= 0) return [];
    await this.ready;
    const result = await this.db.query<{ product_id: string; distance: number }>(`SELECT v.product_id, v.embedding <-> $1::${this.vectorType} AS distance
      FROM product_vectors v JOIN products p ON p.id = v.product_id
      ORDER BY v.embedding <-> $1::${this.vectorType} LIMIT $2`, [vectorLiteral(queryEmbedding, this.dimension), limit]);
    return result.rows.map((row) => ({ productId: Number(row.product_id), distance: Number(row.distance) }));
  }
}
