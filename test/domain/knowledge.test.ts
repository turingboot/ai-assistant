import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import {
  importKnowledgeDocument,
  retrieveKnowledge,
  setKnowledgeDocumentStatus,
} from "../../src/domain/postgres/knowledge.js";
import { buildChunks } from "../../src/domain/knowledge.js";

let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase(); db = fixture.db; dispose = fixture.dispose;
});
afterEach(async () => { await dispose(); });

describe("资料库检索", () => {
  it("只检索已启用且属于指定范围的资料", async () => {
    const returnPolicy = await importKnowledgeDocument(db, {
      scope: "faq",
      title: "退换货政策",
      content: "非定制产品签收后七天内可以申请退换货。",
    });
    await importKnowledgeDocument(db, {
      scope: "product",
      title: "保温杯规格",
      content: "杯身容量为 500ml。",
    });

    expect((await retrieveKnowledge(db, ["退换货"], ["faq"])).hits).toHaveLength(1);
    await setKnowledgeDocumentStatus(db, returnPolicy, "disabled");
    expect((await retrieveKnowledge(db, ["退换货"], ["faq"])).hits).toEqual([]);
  });

  it("将长资料切分为多个证据块，且不负责生成价格规则", async () => {
    await importKnowledgeDocument(db, {
      scope: "product",
      title: "产品说明",
      content: `${"产品材质为不锈钢。".repeat(100)}\n\n大单价格请人工确认。`,
    });

    const hits = await retrieveKnowledge(db, ["大单价格"], ["product"]);
    expect(hits.hits[0]?.content).toContain("大单价格");
    expect((await db.query("SELECT COUNT(*) AS count FROM price_rules")).rows[0]).toMatchObject({ count: "0" });
  });

  it("多个查询词融合后，每份资料最多返回一个最相关证据块", async () => {
    await importKnowledgeDocument(db, {
      scope: "faq",
      title: "退换货政策",
      content: "退换货适用于非定制产品。\n\n退换货申请需要提供订单编号。\n\n退换货运费由客户承担。",
    });
    await importKnowledgeDocument(db, {
      scope: "faq",
      title: "物流说明",
      content: "运费会在下单前确认。",
    });

    const result = await retrieveKnowledge(db, ["退货", "退换货运费"], ["faq"]);
    expect(result.hits.map((hit) => hit.documentId)).toEqual([...new Set(result.hits.map((hit) => hit.documentId))]);
    expect(result.hits[0]?.title).toBe("退换货政策");
  });

  it("从英文 COA 文档中召回中文的质检报告查询", async () => {
    await importKnowledgeDocument(db, {
      scope: "product",
      title: "RET-26032001 COA",
      content: "Certificate of Analysis\nProduct Retatrutide\nPurity: 99.8%",
    });

    expect(await retrieveKnowledge(db, ["质检报告"], ["product"])).toMatchObject({
      status: "ok",
      hits: [expect.objectContaining({ title: "RET-26032001 COA" })],
    });
  });
  it("plain-text SKU/product rows are retained for product-specific retrieval", async () => {
    const demoId = await importKnowledgeDocument(db, {
      scope: "general",
      title: "演示资料",
      content: "## AOD9604\n这只是旧的演示说明，不包含真实用途。",
    });
    const documentId = await importKnowledgeDocument(db, {
      scope: "general",
      title: "已审核资料",
      content: "10AD / AOD9604（10mg×10瓶）\n在非临床模型中，本品作为重组多肽干预工具。\n\n10AM / 5-amino-1mq（10mg×10瓶）\n在细胞筛选平台中，本品作为代谢适应性的小分子探针。",
    });

    expect((await db.query("SELECT tag_value FROM knowledge_chunk_tags WHERE chunk_id IN (SELECT id FROM knowledge_chunks WHERE document_id = $1) AND tag_type = 'product'", [documentId])).rows).toEqual(
      expect.arrayContaining([{ tag_value: "AOD9604" }, { tag_value: "5-AMINO-1MQ" }]),
    );
    await setKnowledgeDocumentStatus(db, demoId, "disabled");

    expect(await retrieveKnowledge(db, ["AOD9604这个产品是用来干什么的"], ["general"])).toMatchObject({
      status: "ok",
      hits: [expect.objectContaining({ title: "已审核资料", content: expect.stringContaining("重组多肽干预工具") })],
    });
    expect(await retrieveKnowledge(db, ["10AM / 5-amino-1mq这个是干什么的"], ["general"])).toMatchObject({
      status: "ok",
      hits: [expect.objectContaining({ title: "已审核资料", content: expect.stringContaining("小分子探针") })],
    });
  });

  it("applies a single product identity to every chunk in a one-product report", async () => {
    const documentId = await importKnowledgeDocument(db, {
      scope: "product",
      title: "TRD-26040101 COA",
      content: "Product Tirzepatide\n\nPurity (HPLC): 99.4%\n\nResidual solvent: N.D.",
    });

    // pg 把 COUNT(*) 这类 bigint 读成字符串,两边都过 Number 再比,免得比的是 "6" 和 6
    const tagged = (await db.query(`SELECT COUNT(DISTINCT t.chunk_id) AS count
      FROM knowledge_chunk_tags t
      WHERE t.tag_type = 'product' AND t.tag_value = 'TIRZEPATIDE'
        AND t.chunk_id IN (SELECT id FROM knowledge_chunks WHERE document_id = $1)`, [documentId])).rows[0] as { count: string };
    const chunks = (await db.query("SELECT COUNT(*) AS count FROM knowledge_chunks WHERE document_id = $1", [documentId])).rows[0] as { count: string };
    expect(Number(tagged.count)).toBe(Number(chunks.count));
  });

  it("creates COA test-result chunks with product and batch context without dropping source rows", async () => {
    const content = `Certificate of Analysis
Product Retatrutide CAS No.: 2381089-83-2
Product No.: RET
Batch No.: RET-26032001

ITEMS SPECIFICATIONS RESULTS
Appearance White or almost white loose powder White loose powder
Purity(HPLC) NLT 98.0% 99.3%
pH 6.5-8.5 7.2
Water content(KF) NMT 8.0% 3.2%
Residual solvent
Acetonitrile NMT 410ppm N.D
Storage Keep in tight container, protect from light.`;
    const documentId = await importKnowledgeDocument(db, { scope: "product", title: "RET-26032001 COA", content });
    const chunks = (await db.query(`SELECT chunk_kind AS kind, content
      FROM knowledge_chunks WHERE document_id = $1 ORDER BY chunk_index`, [documentId])).rows as Array<{ kind: string; content: string }>;
    const results = chunks.filter((chunk) => chunk.kind === "coa_test_result");

    expect(results).toHaveLength(6);
    for (const chunk of results) {
      expect(chunk.content).toContain("Product: Retatrutide");
      expect(chunk.content).toContain("Batch no.: RET-26032001");
    }
    expect(results.map((chunk) => chunk.content).join("\n")).toContain("Purity(HPLC) NLT 98.0% 99.3%");
    expect(results.map((chunk) => chunk.content).join("\n")).toContain("Acetonitrile NMT 410ppm N.D");
    const source = chunks.filter((chunk) => chunk.kind === "coa_source").map((chunk) => chunk.content).join("\n");
    expect(source).toContain("Appearance White or almost white loose powder White loose powder");
    expect(source).toContain("Storage Keep in tight container, protect from light.");
  });

  it("preserves verified COA Markdown as one index and one chunk per test item", () => {
    const chunks = buildChunks("RET-26032001 COA", `### 【COA 表头与基本信息】
- 产品名称 (Product)：Retatrutide

### 【COA 检测项目索引】
- 【ITEMS COUNT】：2

### 【COA 检测数据块】
- 【ITEMS】：Amino acid content - Tyr

### 【COA 检测数据块】
- 【ITEMS】：Residual solvent - DMF`);
    expect(chunks.map((chunk) => chunk.kind)).toEqual(["coa_header", "coa_index", "coa_test_result", "coa_test_result"]);
    expect(chunks.slice(2).map((chunk) => chunk.sectionKey)).toEqual(["amino_acid_content_tyr", "residual_solvent_dmf"]);
  });

  it("creates atomic HPLC metadata and peak chunks with repeated report context", () => {
    const chunks = buildChunks("RET HPLC", `Single Injection Report
Data file: 03 RET-26032001.dx Sequence Name: 20260325 Project Name: test
Sample name: RET-26032001 Operator: xumengchen Instrument: SB-066
Inj. volume: 10.000 Location: P2-D3 Acq. method: RET-20260224.amx Type: Sample
Processing method: *Sample.pmx Sample amount: 0.00 Manually modified: Manual Integration
Signal: VWD1A,Wavelength=214 nm
RT [min] Name Width[min] Area Height Area%
13.508 0.08 3.1137 0.58 0.03
33.933 1.16 11562.2936 680.59 99.27
Sum 11647.89`);

    const instrument = chunks.find((chunk) => chunk.content.includes("HPLC field: instrument"));
    const wavelength = chunks.find((chunk) => chunk.content.includes("HPLC field: wavelength"));
    const peak = chunks.find((chunk) => chunk.content.includes("HPLC field: hplc_peak_2"));
    const overview = chunks.find((chunk) => chunk.content.includes("HPLC structured overview"));
    for (const chunk of [instrument, wavelength, peak, overview]) {
      expect(chunk?.content).toContain("Document type: HPLC report");
      expect(chunk?.content).toContain("Sample ID: RET-26032001");
    }
    expect(instrument?.content).toContain("Value: SB-066");
    expect(wavelength?.content).toContain("Value: 214 nm");
    expect(peak?.content).toContain("Area: 11562.2936");
    expect(overview?.content).toContain("peak_count: 2");
  });

  it("keeps scanned pages and unknown table rows in separate searchable chunks", () => {
    const chunks = buildChunks("unknown scan.pdf", `-- 1 of 2 --
Product: Example Peptide
Test results
Item  Specification  Result
Purity  98.0-100.0%  99.2%
Water  NMT 5.0%  2.1%

-- 2 of 2 --
Notes
Store in a cool, dry place.`);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.some((chunk) => chunk.kind === "scanned_table" && chunk.pageNumber === 1)).toBe(true);
    expect(chunks.some((chunk) => chunk.kind === "scanned_section" && chunk.pageNumber === 2)).toBe(true);
    expect(chunks.filter((chunk) => chunk.pageNumber === 1).every((chunk) => Boolean(chunk.content))).toBe(true);
    expect(chunks.filter((chunk) => chunk.pageNumber === 1).some((chunk) => chunk.content.includes("Purity"))).toBe(true);
  });
});
