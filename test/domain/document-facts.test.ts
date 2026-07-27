import { describe, expect, it } from "vitest";
import { createDb } from "../../src/db/client.js";
import { analyzeDocument, listDocumentFacts, saveDocumentAnalysis } from "../../src/domain/documentFacts.js";
import { importKnowledgeDocument } from "../../src/domain/knowledge.js";

describe("document fact extraction", () => {
  it("extracts confirmed COA fields with product and batch evidence", () => {
    const db = createDb(":memory:");
    const content = `Certificate of Analysis
Product Retatrutide CAS No.: 2381089-83-2
Product No.: RET
Batch No.: RET-26032001
Mfg. Date: Mar. 20th, 2026
Retest Date: Mar. 19th, 2028
Purity: 99.8%`;
    const documentId = importKnowledgeDocument(db, { scope: "product", title: "RET COA", content });
    const analysis = analyzeDocument("RET COA", content);
    saveDocumentAnalysis(db, documentId, "RET.pdf", analysis);

    expect(analysis).toMatchObject({ documentType: "coa", extractionStatus: "ready" });
    expect(listDocumentFacts(db, { product: "Retatrutide", batchNo: "RET-26032001", factType: "quality_report" }))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ field: "cas_number", value: "2381089-83-2" }),
        expect.objectContaining({ field: "batch_number", value: "RET-26032001" }),
      ]));
  });

  it("marks image-like HPLC documents for review instead of manufacturing facts", () => {
    expect(analyzeDocument("RET HPLC", "-- 1 of 1 --")).toMatchObject({
      documentType: "hplc",
      extractionStatus: "needs_review",
      facts: [],
    });
  });

  it("stores every simple COA table row with its specification, result, and conclusion", () => {
    const db = createDb(":memory:");
    const content = `Certificate of Analysis
Product Retatrutide CAS No.: 2381089-83-2
Product No.: RET
Batch No.: RET-26032001

ITEMS SPECIFICATIONS RESULTS
pH 6.5-8.5 7.2
    Sodium ion 1.0～2.0% 1.6%
Mass spectrum 4731.4±1.0 4732.2`;
    const documentId = importKnowledgeDocument(db, { scope: "product", title: "RET COA", content });
    saveDocumentAnalysis(db, documentId, "RET.pdf", analyzeDocument("RET COA", content));

    const results = listDocumentFacts(db, { product: "Retatrutide", batchNo: "RET-26032001", factType: "quality_result" });
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "ph", value: expect.stringContaining("Specification: 6.5-8.5\nResult: 7.2\nConclusion: Conforms") }),
      expect.objectContaining({ field: "sodium_ion", value: expect.stringContaining("Specification: 1.0～2.0%\nResult: 1.6%\nConclusion: Conforms") }),
      expect.objectContaining({ field: "mass_spectrum", value: expect.stringContaining("Specification: 4731.4±1.0\nResult: 4732.2\nConclusion: Conforms") }),
    ]));
  });
});
