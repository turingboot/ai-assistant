import { beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/client.js";
import {
  importKnowledgeDocument,
  indexKnowledgeDocument,
  retrieveKnowledge,
} from "../../src/domain/knowledge.js";
import { SqliteVecSemanticIndex } from "../../src/domain/semanticIndex.js";
import type { EmbeddingProvider } from "../../src/domain/embeddings.js";

let db: Db;

beforeEach(() => {
  db = createDb(":memory:");
});

describe("SQLite semantic knowledge index", () => {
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

  it("keeps document prices out of formal quote rules", () => {
    importKnowledgeDocument(db, {
      scope: "product",
      title: "AL-100 资料",
      content: "型号：AL-100\n100 件以上：9 USD",
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM price_rules").get()).toMatchObject({ count: 0 });
  });
});
