import { beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/client.js";
import {
  importKnowledgeDocument,
  indexKnowledgeDocument,
  retrieveKnowledge,
} from "../../src/domain/knowledge.js";
import { SqliteVecSemanticIndex } from "../../src/domain/semanticIndex.js";
import type { EmbeddingProvider } from "../../src/domain/embeddings.js";
import { findDirectFaqMatchSemantic, indexFaq, upsertFaq } from "../../src/domain/faqs.js";

let db: Db;

beforeEach(() => {
  db = createDb(":memory:");
});

describe("SQLite semantic knowledge index", () => {
  it("stores FAQ vectors by faqId, separate from knowledge chunks", async () => {
    const faqId = upsertFaq(db, { question: "支持退货吗", answer: "支持。" });
    const index = new SqliteVecSemanticIndex(db, 3);
    const provider: EmbeddingProvider = { embed: async (inputs) => inputs.map(() => [0, 1, 0]) };
    await indexFaq(db, faqId, provider, index);
    expect(index.searchFaq([0, 1, 0], 1)[0]?.faqId).toBe(faqId);
    expect(db.prepare("SELECT COUNT(*) AS count FROM knowledge_chunks").get()).toMatchObject({ count: 0 });
  });
  it("falls back to lexical FAQ matching when embeddings are unavailable", async () => {
    upsertFaq(db, { question: "支持退货吗", answer: "非定制产品支持退货。" });
    const provider: EmbeddingProvider = {
      embed: async () => { throw new TypeError("fetch failed"); },
    };
    const index = new SqliteVecSemanticIndex(db, 3);

    await expect(findDirectFaqMatchSemantic(db, "支持退货吗", provider, index)).resolves.toMatchObject({
      answer: "非定制产品支持退货。",
    });
  });
  it("adds semantic recall to lexical retrieval without changing document scope", async () => {
    const documentId = importKnowledgeDocument(db, {
      scope: "product",
      title: "轻量水壶",
      content: "型号：AL-100\n杯身使用铝合金，适合户外携带。",
    });
    const index = new SqliteVecSemanticIndex(db, 3);
    const provider: EmbeddingProvider = {
      embed: async (inputs) => inputs.map(() => [1, 0, 0]),
    };
    await indexKnowledgeDocument(db, documentId, provider, index);

    const semanticOnly = retrieveKnowledge(db, ["unrelated request"], ["product"], index, [1, 0, 0]);
    expect(semanticOnly.hits[0]).toMatchObject({ documentId, title: "轻量水壶" });
    expect(semanticOnly.status).toBe("ok");
    expect(retrieveKnowledge(db, ["unrelated request"], ["faq"], index, [1, 0, 0]).hits).toEqual([]);
  });

  it("writes SKU/model tags as high-confidence product signals", () => {
    const documentId = importKnowledgeDocument(db, {
      scope: "product",
      title: "AL-100 产品说明",
      content: "型号：AL-100\n材质：铝合金",
    });
    const tags = db.prepare(`SELECT tag_type AS type, tag_value AS value
      FROM knowledge_chunk_tags WHERE chunk_id IN (SELECT id FROM knowledge_chunks WHERE document_id = ?)`)
      .all(documentId);
    expect(tags).toContainEqual({ type: "model", value: "AL-100" });
  });

  it("inherits report identity tags into every COA chunk and hard-filters by report number", () => {
    const trd = importKnowledgeDocument(db, {
      scope: "general",
      title: "TRD-26040101 COA.pdf",
      content: "Certificate of Analysis\nProduct No.: TRD\nBatch No.: TRD-26040101\nPurity: 99.8%\nAssay: Pass",
    });
    importKnowledgeDocument(db, {
      scope: "general",
      title: "TRD-26040202 COA.pdf",
      content: "Certificate of Analysis\nProduct No.: TRD\nBatch No.: TRD-26040202\nPurity: 98.1%\nAssay: Fail",
    });

    const tags = db.prepare(`SELECT COUNT(*) AS count FROM knowledge_chunk_tags
      WHERE chunk_id IN (SELECT id FROM knowledge_chunks WHERE document_id = ?) AND tag_type = 'report' AND tag_value = 'TRD-26040101'`)
      .get(trd) as { count: number };
    expect(tags.count).toBeGreaterThan(0);

    const result = retrieveKnowledge(db, ["TRD-26040101 purity"], ["general"]);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]?.documentId).toBe(trd);
    expect(result.hits[0]?.content).toContain("99.8%");
    expect(result.hits[0]?.content).not.toContain("98.1%");
  });

  it("ranks a named product ahead of unrelated documents while retaining fallback recall", () => {
    const productDocument = importKnowledgeDocument(db, {
      scope: "general",
      title: "product-knowledge-demo.md",
      content: "## Acetic Acid solution 1%\n演示特点：容量区分明显，便于测试产品介绍检索。",
    });
    importKnowledgeDocument(db, {
      scope: "general",
      title: "TRD-26040101 COA.pdf",
      content: "Certificate of Analysis\nProduct Tirzepatide\nBatch No.: TRD-26040101\npH: 6.5-8.5\nHPLC: Pass",
    });

    const result = retrieveKnowledge(db, ["Acetic Acid solution 1% 有什么特点"], ["general"]);
    expect(result.hits.length).toBeGreaterThanOrEqual(1);
    expect(result.hits[0]?.documentId).toBe(productDocument);
    expect(result.hits[0]?.content).toContain("容量区分明显");
    expect(result.hits[0]?.content).not.toContain("pH");
  });

  it("keeps document prices out of formal quote rules", () => {
    importKnowledgeDocument(db, {
      scope: "product",
      title: "AL-100 资料",
      content: "型号：AL-100\n100 件以上：9 USD",
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM price_rules").get()).toMatchObject({ count: 0 });
  });
});
