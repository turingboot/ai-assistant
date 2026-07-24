import { beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/client.js";
import {
  importKnowledgeDocument,
  retrieveKnowledge,
  setKnowledgeDocumentStatus,
} from "../../src/domain/knowledge.js";

let db: Db;

beforeEach(() => {
  db = createDb(":memory:");
});

describe("资料库检索", () => {
  it("只检索已启用且属于指定范围的资料", () => {
    const returnPolicy = importKnowledgeDocument(db, {
      scope: "faq",
      title: "退换货政策",
      content: "非定制产品签收后七天内可以申请退换货。",
    });
    importKnowledgeDocument(db, {
      scope: "product",
      title: "保温杯规格",
      content: "杯身容量为 500ml。",
    });

    expect(retrieveKnowledge(db, ["退换货"], ["faq"]).hits).toHaveLength(1);
    setKnowledgeDocumentStatus(db, returnPolicy, "disabled");
    expect(retrieveKnowledge(db, ["退换货"], ["faq"]).hits).toEqual([]);
  });

  it("将长资料切分为多个证据块，且不负责生成价格规则", () => {
    importKnowledgeDocument(db, {
      scope: "product",
      title: "产品说明",
      content: `${"产品材质为不锈钢。".repeat(100)}\n\n大单价格请人工确认。`,
    });

    const hits = retrieveKnowledge(db, ["大单价格"], ["product"]);
    expect(hits.hits[0]?.content).toContain("大单价格");
    expect(db.prepare("SELECT COUNT(*) AS count FROM price_rules").get()).toMatchObject({ count: 0 });
  });

  it("多个查询词融合后，每份资料最多返回一个最相关证据块", () => {
    importKnowledgeDocument(db, {
      scope: "faq",
      title: "退换货政策",
      content: "退换货适用于非定制产品。\n\n退换货申请需要提供订单编号。\n\n退换货运费由客户承担。",
    });
    importKnowledgeDocument(db, {
      scope: "faq",
      title: "物流说明",
      content: "运费会在下单前确认。",
    });

    const result = retrieveKnowledge(db, ["退货", "退换货运费"], ["faq"]);
    expect(result.hits.map((hit) => hit.documentId)).toEqual([...new Set(result.hits.map((hit) => hit.documentId))]);
    expect(result.hits[0]?.title).toBe("退换货政策");
  });

  it("从英文 COA 文档中召回中文的质检报告查询", () => {
    importKnowledgeDocument(db, {
      scope: "product",
      title: "RET-26032001 COA",
      content: "Certificate of Analysis\nProduct Retatrutide\nPurity: 99.8%",
    });

    expect(retrieveKnowledge(db, ["质检报告"], ["product"])).toMatchObject({
      status: "ok",
      hits: [expect.objectContaining({ title: "RET-26032001 COA" })],
    });
  });
  it("plain-text SKU/product rows are retained for product-specific retrieval", () => {
    const demoId = importKnowledgeDocument(db, {
      scope: "general",
      title: "演示资料",
      content: "## AOD9604\n这只是旧的演示说明，不包含真实用途。",
    });
    const documentId = importKnowledgeDocument(db, {
      scope: "general",
      title: "已审核资料",
      content: "10AD / AOD9604（10mg×10瓶）\n在非临床模型中，本品作为重组多肽干预工具。\n\n10AM / 5-amino-1mq（10mg×10瓶）\n在细胞筛选平台中，本品作为代谢适应性的小分子探针。",
    });

    expect(db.prepare("SELECT tag_value FROM knowledge_chunk_tags WHERE chunk_id IN (SELECT id FROM knowledge_chunks WHERE document_id = ?) AND tag_type = 'product'").all(documentId)).toEqual(
      expect.arrayContaining([{ tag_value: "AOD9604" }, { tag_value: "5-AMINO-1MQ" }]),
    );
    setKnowledgeDocumentStatus(db, demoId, "disabled");

    expect(retrieveKnowledge(db, ["AOD9604这个产品是用来干什么的"], ["general"])).toMatchObject({
      status: "ok",
      hits: [expect.objectContaining({ title: "已审核资料", content: expect.stringContaining("重组多肽干预工具") })],
    });
    expect(retrieveKnowledge(db, ["10AM / 5-amino-1mq这个是干什么的"], ["general"])).toMatchObject({
      status: "ok",
      hits: [expect.objectContaining({ title: "已审核资料", content: expect.stringContaining("小分子探针") })],
    });
  });

  it("applies a single product identity to every chunk in a one-product report", () => {
    const documentId = importKnowledgeDocument(db, {
      scope: "product",
      title: "TRD-26040101 COA",
      content: "Product Tirzepatide\n\nPurity (HPLC): 99.4%\n\nResidual solvent: N.D.",
    });

    expect(db.prepare(`SELECT COUNT(DISTINCT t.chunk_id) AS count
      FROM knowledge_chunk_tags t
      WHERE t.tag_type = 'product' AND t.tag_value = 'TIRZEPATIDE'
        AND t.chunk_id IN (SELECT id FROM knowledge_chunks WHERE document_id = ?)`).get(documentId)).toMatchObject({ count: 3 });
  });
});
