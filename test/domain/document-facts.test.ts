import { afterEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import { analyzeDocument, listDocumentFacts, saveDocumentAnalysis } from "../../src/domain/postgres/documentFacts.js";
import { importKnowledgeDocument } from "../../src/domain/postgres/knowledge.js";

let dispose: (() => Promise<void>) | undefined;

describe("document fact extraction", () => {
  it("extracts confirmed COA fields with product and batch evidence", async () => {
    const fixture = await createPostgresTestDatabase();
    const db = fixture.db;
    dispose = fixture.dispose;
    const content = `Certificate of Analysis
Product Retatrutide CAS No.: 2381089-83-2
Product No.: RET
Batch No.: RET-26032001
Mfg. Date: Mar. 20th, 2026
Retest Date: Mar. 19th, 2028
Purity: 99.8%`;
    const documentId = await importKnowledgeDocument(db, { scope: "product", title: "RET COA", content });
    const analysis = analyzeDocument("RET COA", content);
    await saveDocumentAnalysis(db, documentId, "RET.pdf", analysis);

    expect(analysis).toMatchObject({ documentType: "coa", extractionStatus: "ready" });
    expect(await listDocumentFacts(db, { product: "Retatrutide", scope: { batch: "RET-26032001" }, factType: "quality_report" }))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ field: "cas_number", value: "2381089-83-2" }),
        expect.objectContaining({ field: "batch_number", value: "RET-26032001" }),
      ]));
  });

  it("marks image-like HPLC documents for review instead of manufacturing facts", async () => {
    expect(analyzeDocument("RET HPLC", "-- 1 of 1 --")).toMatchObject({
      documentType: "hplc",
      extractionStatus: "needs_review",
      facts: [],
    });
  });

  it("stores every simple COA table row with its specification, result, and conclusion", async () => {
    const fixture = await createPostgresTestDatabase();
    const db = fixture.db;
    dispose = fixture.dispose;
    const content = `Certificate of Analysis
Product Retatrutide CAS No.: 2381089-83-2
Product No.: RET
Batch No.: RET-26032001

ITEMS SPECIFICATIONS RESULTS
pH 6.5-8.5 7.2
    Sodium ion 1.0～2.0% 1.6%
Mass spectrum 4731.4±1.0 4732.2`;
    const documentId = await importKnowledgeDocument(db, { scope: "product", title: "RET COA", content });
    await saveDocumentAnalysis(db, documentId, "RET.pdf", analyzeDocument("RET COA", content));

    const results = await listDocumentFacts(db, { product: "Retatrutide", scope: { batch: "RET-26032001" }, factType: "quality_result" });
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "ph", value: expect.stringContaining("Specification: 6.5-8.5\nResult: 7.2\nConclusion: Conforms") }),
      expect.objectContaining({ field: "sodium_ion", value: expect.stringContaining("Specification: 1.0～2.0%\nResult: 1.6%\nConclusion: Conforms") }),
      expect.objectContaining({ field: "mass_spectrum", value: expect.stringContaining("Specification: 4731.4±1.0\nResult: 4732.2\nConclusion: Conforms") }),
    ]));
  });

  it("stores every amino-acid row as an independently queryable quality fact", async () => {
    const fixture = await createPostgresTestDatabase();
    const db = fixture.db;
    dispose = fixture.dispose;
    const content = `Certificate of Analysis
Product Retatrutide CAS No.: 2381089-83-2
Product No.: RET
Batch No.: RET-26032001
Amino acid content
Tyr: 2.7-3.3
Aib: 1.8-2.2
Glu: 4.5-5.5
3.0
2.0
5.0
Conforms`;
    const documentId = await importKnowledgeDocument(db, { scope: "product", title: "RET COA", content });
    await saveDocumentAnalysis(db, documentId, "RET.pdf", analyzeDocument("RET COA", content));

    const results = await listDocumentFacts(db, { product: "Retatrutide", scope: { batch: "RET-26032001" }, factType: "quality_result" });
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "amino_acid_content_tyr", value: expect.stringContaining("Item: Tyr\nSpecification: 2.7-3.3\nResult: 3.0") }),
      expect.objectContaining({ field: "amino_acid_content_aib", value: expect.stringContaining("Item: Aib\nSpecification: 1.8-2.2\nResult: 2.0") }),
      expect.objectContaining({ field: "amino_acid_content_glu", value: expect.stringContaining("Item: Glu\nSpecification: 4.5-5.5\nResult: 5.0") }),
    ]));
  });

  it("extracts a normalized HPLC peak table without a model-generated summary", () => {
    const analysis = analyzeDocument("RET HPLC", `Single Injection Report
Sample name
RET-26032001
RT [min] Name Width [min] Area Height Area%
33.933 0.441 1234567 103211 99.27
Sum`);
    expect(analysis).toMatchObject({ documentType: "hplc", extractionStatus: "ready" });
    expect(analysis.facts).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "hplc_peak_1", value: expect.stringContaining("Retention time: 33.933 min") }),
    ]));
  });

  it("extracts flattened HPLC header fields", () => {
    const analysis = analyzeDocument("RET HPLC", "Single Injection Report Agilent Technologies\nSample name: RET-26032001 Operator: xumengchen Instrument: SB-066 Injection date: 2026-03-25\nInj. volume: 10.000 Location: P2-D3 Acq. method: RET-20260224.amx Processing method: *Sample.pmx\nRT [min] Name Width [min] Area Height Area%\n33.933 1.16 11562.2936 680.59 99.27\nSum");
    expect(analysis.facts).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "sample_name", value: "RET-26032001", scope: { batch: "RET-26032001" } }),
      expect.objectContaining({ field: "instrument", value: "SB-066" }),
      expect.objectContaining({ field: "acquisition_method", value: "RET-20260224.amx" }),
      expect.objectContaining({ field: "processing_method", value: "*Sample.pmx" }),
    ]));
  });

  it("extracts every HPLC header field, wavelength, and an exact overview fact", () => {
    const content = `Single Injection Report Agilent Technologies
Data file: 03 RET-26032001.dx Sequence Name: 20260325 Project Name: test
Sample name: RET-26032001 Operator: xumengchen Instrument: SB-066 Injection date: 2026-03-25 11:58:09+08:00
Inj. volume: 10.000 Location: P2-D3 Acq. method: RET-20260224.amx Type: Sample
Processing method: *Sample.pmx Sample amount: 0.00 Manually modified: Manual Integration
Signal: VWD1A,Wavelength=214 nm
RT [min] Name Width[min] Area Height Area%
13.508 0.08 3.1137 0.58 0.03
33.933 1.16 11562.2936 680.59 99.27
Sum 11647.89`;
    const analysis = analyzeDocument("RET HPLC", content);
    const fields = new Map(analysis.facts.map((fact) => [fact.field, fact]));

    expect(fields.get("data_file")?.value).toBe("03 RET-26032001.dx");
    expect(fields.get("sequence_name")?.value).toBe("20260325");
    expect(fields.get("project_name")?.value).toBe("test");
    expect(fields.get("operator")?.value).toBe("xumengchen");
    expect(fields.get("instrument")?.value).toBe("SB-066");
    expect(fields.get("injection_volume")?.value).toBe("10.000 (unit not stated in report)");
    expect(fields.get("type")?.value).toBe("Sample");
    expect(fields.get("sample_amount")?.value).toBe("0.00");
    expect(fields.get("manually_modified")?.value).toBe("Manual Integration");
    expect(fields.get("wavelength")?.value).toBe("214 nm");
    expect(fields.get("hplc_instrument")?.value).toBe("SB-066");
    expect(fields.get("manufacturing_injection_date")?.value).toBe("2026-03-25 11:58:09+08:00");
    expect(fields.get("detection_wavelength")?.value).toBe("214 nm");
    expect(fields.get("hplc")?.value).toContain("main_peak: Section: HPLC peak table");
    expect(fields.get("hplc")?.value).toContain("peak_count: 2");
    expect(fields.get("hplc")?.value).toContain("Area: 11562.2936");
  });

  it("uses an explicit HPLC product name without relying on the sample-code prefix", async () => {
    const fixture = await createPostgresTestDatabase();
    const db = fixture.db;
    dispose = fixture.dispose;
    const content = `Single Injection Report
Product name: Retatrutide
Sample name: RET-26032001
Signal: VWD1A,Wavelength=214 nm
RT [min] Name Width [min] Area Height Area%
33.933 1.16 11562.2936 680.59 99.27
Sum`;
    const documentId = await importKnowledgeDocument(db, { scope: "product", title: "RET HPLC", content });
    await saveDocumentAnalysis(db, documentId, "RET HPLC.pdf", analyzeDocument("RET HPLC", content));

    expect(await listDocumentFacts(db, { product: "Retatrutide", scope: { batch: "RET-26032001" }, factType: "quality_result" }))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ documentId, field: "hplc_peak_1", productName: "Retatrutide" }),
      ]));
    const chunks = (await db.query<{ content: string }>("SELECT content FROM knowledge_chunks WHERE document_id = $1", [documentId])).rows;
    expect(chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: expect.stringContaining("Document type: HPLC report\nProduct: Retatrutide\nSample ID: RET-26032001") }),
    ]));
  });

  it("links an earlier HPLC report when a COA with the same batch number arrives later", async () => {
    const fixture = await createPostgresTestDatabase();
    const db = fixture.db;
    dispose = fixture.dispose;
    const hplcContent = `Single Injection Report
Sample name: RET-26032001
Signal: VWD1A,Wavelength=214 nm
RT [min] Name Width [min] Area Height Area%
33.933 1.16 11562.2936 680.59 99.27
Sum`;
    const hplcId = await importKnowledgeDocument(db, { scope: "product", title: "RET HPLC", content: hplcContent });
    await saveDocumentAnalysis(db, hplcId, "RET HPLC.pdf", analyzeDocument("RET HPLC", hplcContent));

    const coaContent = `Certificate of Analysis
Product Retatrutide CAS No.: 2381089-83-2
Product No.: RET
Batch No.: RET-26032001
Purity: 99.8%`;
    const coaId = await importKnowledgeDocument(db, { scope: "product", title: "RET COA", content: coaContent });
    await saveDocumentAnalysis(db, coaId, "RET COA.pdf", analyzeDocument("RET COA", coaContent));

    expect(await listDocumentFacts(db, { product: "Retatrutide", scope: { batch: "RET-26032001" }, factType: "quality_result" }))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ documentId: hplcId, field: "hplc_peak_1", productName: "Retatrutide", productCode: "RET" }),
      ]));
    const chunks = (await db.query<{ content: string }>("SELECT content FROM knowledge_chunks WHERE document_id = $1", [hplcId])).rows;
    expect(chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: expect.stringContaining("Document type: HPLC report\nProduct: Retatrutide\nProduct code: RET\nSample ID: RET-26032001") }),
    ]));
  });
});

afterEach(async () => {
  await dispose?.();
  dispose = undefined;
});

/**
 * `scope` 取代了写死的 `batch_no` 列。这组用例证明它对非医药维度同样成立 ——
 * 这是「换品类只改配置」的一部分:一份尺码表描述的是某个尺码,不是某个批次。
 */
describe("事实作用域不再绑定批号", () => {
  it("按任意维度存取事实,并且不同作用域互不串", async () => {
    const fixture = await createPostgresTestDatabase();
    const db = fixture.db;
    dispose = fixture.dispose;

    const documentId = await importKnowledgeDocument(db, {
      scope: "product", title: "纯棉T恤 尺码表", content: "尺码表",
    });
    await saveDocumentAnalysis(db, documentId, "size-chart.pdf", {
      documentType: "size_chart",
      extractionStatus: "ready",
      summary: "尺码表",
      facts: [
        { factType: "spec_sheet", productName: "纯棉T恤", scope: { size: "L" },
          field: "chest", value: "104cm", evidence: "L 胸围 104cm", confidence: 1, status: "confirmed" },
        { factType: "spec_sheet", productName: "纯棉T恤", scope: { size: "M" },
          field: "chest", value: "100cm", evidence: "M 胸围 100cm", confidence: 1, status: "confirmed" },
      ],
    });

    const large = await listDocumentFacts(db, { product: "纯棉T恤", scope: { size: "L" } });
    expect(large).toHaveLength(1);
    expect(large[0]).toMatchObject({ field: "chest", value: "104cm" });

    // 不带作用域时两个尺码都在,证明筛选确实是靠 scope 而不是碰巧只存了一条
    expect(await listDocumentFacts(db, { product: "纯棉T恤" })).toHaveLength(2);
  });

  it("未经人工确认的事实不会被返回(泛化后这道闸门必须仍然成立)", async () => {
    const fixture = await createPostgresTestDatabase();
    const db = fixture.db;
    dispose = fixture.dispose;

    const documentId = await importKnowledgeDocument(db, {
      scope: "product", title: "成分表", content: "成分",
    });
    await saveDocumentAnalysis(db, documentId, "ingredients.pdf", {
      documentType: "ingredient",
      extractionStatus: "needs_review",
      summary: "成分表",
      facts: [
        { factType: "ingredient", productName: "洗发水", field: "surfactant",
          value: "月桂醇聚醚硫酸酯钠", evidence: "成分:月桂醇聚醚硫酸酯钠", confidence: 0.6, status: "needs_review" },
      ],
    });

    expect(await listDocumentFacts(db, { product: "洗发水" })).toEqual([]);
  });
});
