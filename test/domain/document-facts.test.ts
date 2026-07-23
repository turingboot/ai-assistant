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
});
