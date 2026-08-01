import type { LegacySynchronousDatabase as Db } from "../db/database.js";

export type DocumentType = "catalog" | "coa" | "hplc" | "general";
export type ExtractionStatus = "ready" | "needs_review" | "failed";

export interface ParsedDocumentFact {
  factType: "product" | "quality_report" | "quality_result" | "document_note";
  productCode?: string;
  productName?: string;
  batchNo?: string;
  field: string;
  value: string;
  evidence: string;
  pageNumber?: number | undefined;
  confidence: number;
  status: "confirmed" | "needs_review";
}

function pageNumberAt(text: string, offset: number): number | undefined {
  const prefix = text.slice(0, offset);
  const markers = [...prefix.matchAll(/--\s*(\d+)\s+of\s+\d+\s*--/giu)];
  const last = markers.at(-1)?.[1];
  return last ? Number(last) : undefined;
}

export interface DocumentAnalysis {
  documentType: DocumentType;
  extractionStatus: ExtractionStatus;
  summary: string;
  facts: ParsedDocumentFact[];
}

export interface DocumentFact extends Omit<ParsedDocumentFact, "pageNumber"> {
  id: number;
  documentId: number;
  pageNumber: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface StoredDocumentAnalysis {
  documentId: number;
  documentType: DocumentType;
  extractionStatus: ExtractionStatus;
  sourceFilename: string | null;
  sourceType: "native_pdf" | "ocr_pdf" | "baidu_ocr_pdf" | "docx" | "text" | "manual";
  summary: string;
  createdAt: number;
  updatedAt: number;
}

function qualityFieldKey(label: string): string {
  return label.trim().toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
}

function qualityValue(specification: string, result: string, conclusion = "Conforms"): string {
  return `Specification: ${specification}\nResult: ${result}\nConclusion: ${conclusion}`;
}

const COMMON_COA_TEST_LABELS = [
  "Solution clarity and color",
  "Amino acid content",
  "Related substances(HPLC)",
  "Related substances",
  "Purity(HPLC)",
  "pH",
  "Water content(KF)",
  "Bacterial endotoxins",
  "Microbial Limits",
  "Total aerobic bacteria",
  "Mould & Yeast",
  "Residual solvent",
  "Peptide content",
  "Mass spectrum",
  "Acid group ions",
  "Acetate ion",
  "Sodium ion",
  "Appearance",
  "Solubility",
  "Identification",
  "Oligomer",
  "Assay",
  "Storage",
] as const;

function coaTestFieldKey(body: string): string {
  const normalized = body.toLocaleLowerCase();
  const label = COMMON_COA_TEST_LABELS.find((candidate) => normalized.startsWith(candidate.toLocaleLowerCase()));
  return qualityFieldKey(label ?? body.split("\n", 1)[0] ?? "");
}

/** Preserve each supplier-defined COA test item as one evidence-backed fact. */
function coaResultFacts(db: Db, documentId: number, facts: readonly ParsedDocumentFact[]): ParsedDocumentFact[] {
  const identity = facts.find((fact) => fact.factType === "quality_report");
  if (!identity) return [];
  const chunks = db.prepare(`SELECT content, page_number AS pageNumber FROM knowledge_chunks
    WHERE document_id = ? AND chunk_kind = 'coa_test_result' ORDER BY chunk_index`).all(documentId) as Array<{
      content: string;
      pageNumber: number | null;
    }>;
  const results: ParsedDocumentFact[] = [];
  for (const chunk of chunks) {
    const body = /\nTest item:\n([\s\S]+)$/u.exec(chunk.content)?.[1]?.trim();
    const field = body ? coaTestFieldKey(body) : "";
    if (!body || !field || field === "conclusion") continue;
    results.push({
      factType: "quality_result",
      ...(identity.productCode ? { productCode: identity.productCode } : {}),
      ...(identity.productName ? { productName: identity.productName } : {}),
      ...(identity.batchNo ? { batchNo: identity.batchNo } : {}),
      field,
      value: body,
      evidence: body,
      ...(chunk.pageNumber === null ? {} : { pageNumber: chunk.pageNumber }),
      confidence: 0.98,
      status: "confirmed",
    });
  }
  return results;
}

function capturedFact(
  text: string,
  pattern: RegExp,
  field: string,
  context: Omit<ParsedDocumentFact, "field" | "value" | "evidence">,
): ParsedDocumentFact | undefined {
  const match = pattern.exec(text);
  const value = match?.[1]?.replace(/\s+/gu, " ").trim();
  if (!match || !value) return undefined;
  return { ...context, field, value, evidence: match[0].trim(), ...(match.index === undefined ? {} : { pageNumber: pageNumberAt(text, match.index) }) };
}

function detectDocumentType(title: string, content: string): DocumentType {
  const source = `${title}\n${content}`.toLowerCase();
  if (/certificate\s+of\s+analysis|\bcoa\b/u.test(source)) return "coa";
  if (/\bhplc\b|chromatogram|chromatography|single\s+injection\s+report|retention\s+time|area\s*%/u.test(source)) return "hplc";
  if (/catalog|price\/?\$|price\/?usd|specifications/u.test(source)) return "catalog";
  return "general";
}

function firstProduct(content: string): { name?: string; code?: string } {
  const name = /Product\s+([A-Za-z][A-Za-z0-9() +\-/]{2,80}?)(?=\s+(?:CAS|Product\s+No|Molecular|Batch)|$)/iu.exec(content)?.[1]?.trim();
  const code = /Product\s+No\.?\s*[:：]?\s*([A-Za-z0-9_-]{2,64})/iu.exec(content)?.[1]?.trim();
  return { ...(name ? { name } : {}), ...(code ? { code } : {}) };
}

function coaFacts(content: string): ParsedDocumentFact[] {
  const product = firstProduct(content);
  const batchNo = /Batch\s+No\.?\s*[:：]?\s*([A-Za-z0-9_-]{2,64})/iu.exec(content)?.[1]?.trim();
  const context = {
    factType: "quality_report" as const,
    ...(product.code ? { productCode: product.code } : {}),
    ...(product.name ? { productName: product.name } : {}),
    ...(batchNo ? { batchNo } : {}),
    confidence: 0.98,
    status: "confirmed" as const,
  };
  const patterns: Array<[RegExp, string]> = [
    [/CAS\s*(?:No\.)?\s*[:：]?\s*([0-9-]{5,})/iu, "cas_number"],
    [/Product\s+No\.?\s*[:：]?\s*([A-Za-z0-9_-]{2,64})/iu, "product_code"],
    [/Batch\s+No\.?\s*[:：]?\s*([A-Za-z0-9_-]{2,64})/iu, "batch_number"],
    [/Mfg\.?\s*Date\s*[:：]?\s*(.{3,80}?)(?=\s+Retest\s+Date|[\n\r【]|$)/iu, "manufacturing_date"],
    [/Retest\s+Date\s*[:：]?\s*([^\n\r【]{3,80})/iu, "retest_date"],
    [/Purity\s*[:：]?\s*([><=\s\d.]+%)/iu, "purity"],
  ];
  const facts = patterns.map(([pattern, field]) => capturedFact(content, pattern, field, context)).filter((fact): fact is ParsedDocumentFact => Boolean(fact));
  if (product.name) {
    const evidence = `Product ${product.name}`;
    facts.unshift({ ...context, field: "product_name", value: product.name, evidence, ...(content.indexOf(evidence) < 0 ? {} : { pageNumber: pageNumberAt(content, content.indexOf(evidence)) }) });
  }
  return [...facts, ...inlineCoaTableFacts(content, context), ...coaTableFacts(content, context)];
}

/** Parse an actual ITEMS / SPECIFICATIONS / RESULTS row without inventing a schema per supplier. */
function inlineCoaTableFacts(
  content: string,
  context: Omit<ParsedDocumentFact, "field" | "value" | "evidence">,
): ParsedDocumentFact[] {
  const lines = content.replace(/\r\n/gu, "\n").split("\n").map((line) => line.trim()).filter(Boolean);
  const header = lines.findIndex((line) => /\bitems?\b.*\bspecifications?\b.*\bresults?\b/iu.test(line));
  if (header < 0) return [];
  const labels = [...COMMON_COA_TEST_LABELS].sort((left, right) => right.length - left.length)
    .map((label) => label.replace(/[()]/gu, "\\$&")).join("|");
  const matcher = new RegExp(`^(${labels})\\s+(.+?)\\s+(\\S+)$`, "iu");
  const parsed: ParsedDocumentFact[] = [];
  for (const line of lines.slice(header + 1)) {
    const match = matcher.exec(line);
    if (!match) continue;
    const item = match[1]!.trim();
    const specification = match[2]!.trim();
    const result = match[3]!.trim();
    const offset = content.indexOf(line);
    parsed.push({
      ...context,
      factType: "quality_result",
      field: qualityFieldKey(item),
      value: qualityValue(specification, result),
      evidence: line,
      ...(offset < 0 ? {} : { pageNumber: pageNumberAt(content, offset) }),
      confidence: 0.98,
      status: "confirmed",
    });
  }
  return parsed;
}

/**
 * COA reports commonly flatten a three-column table into an item/specification
 * block followed by an equally-sized result block. Keep the source labels in
 * every fact so callers can query either a section (Amino acid content) or an
 * individual item (Tyr) without relying on a customer-language word list.
 */
function coaTableFacts(
  content: string,
  context: Omit<ParsedDocumentFact, "field" | "value" | "evidence">,
): ParsedDocumentFact[] {
  const lines = content.replace(/\r\n/gu, "\n").split("\n").map((line) => line.trim()).filter(Boolean);
  const sectionStart = lines.findIndex((line) => /^amino\s+acid\s+content$/iu.test(line));
  if (sectionStart < 0) return [];

  const section = lines[sectionStart]!;
  const entries: Array<{ item: string; specification: string }> = [];
  let index = sectionStart + 1;
  for (; index < lines.length; index++) {
    const match = /^([^:]{1,80}):\s*(.+)$/u.exec(lines[index]!);
    if (!match) break;
    entries.push({ item: match[1]!.trim(), specification: match[2]!.trim() });
  }
  if (entries.length === 0) return [];

  const resultLines = lines.slice(index);
  const observedResults: string[] = [];
  for (const value of resultLines) {
    // A result row must be a concrete reading or an explicit conformance
    // marker. This prevents the next COA section title becoming a fake result.
    if (/^(?:\d+(?:\.\d+)?|n\.?d\.?|conforms|pass)$/iu.test(value)) observedResults.push(value);
    else break;
  }
  if (observedResults.length === 0) return [];
  const conclusion = observedResults.at(-1) && /^(conforms|pass)$/iu.test(observedResults.at(-1)!)
    ? observedResults.pop()!
    : "Conforms";
  const evidence = [section, ...entries.map((entry) => `${entry.item}: ${entry.specification}`), ...observedResults, conclusion].join("\n");
  const offset = content.toLocaleLowerCase().indexOf(section.toLocaleLowerCase());

  return entries.flatMap((entry, position) => {
    const result = observedResults[position];
    if (!result) return [];
    return [{
    ...context,
    factType: "quality_result" as const,
    field: `${qualityFieldKey(section)}_${qualityFieldKey(entry.item)}`,
    value: `Section: ${section}\nItem: ${entry.item}\n${qualityValue(entry.specification, result, conclusion)}`,
    evidence,
    ...(offset < 0 ? {} : { pageNumber: pageNumberAt(content, offset) }),
    confidence: 0.98,
    status: "confirmed" as const,
    }];
  });
}

const HPLC_HEADER_LABELS = [
  "Product name", "Product",
  "Sample name", "Data file", "Sequence Name", "Project Name", "Operator",
  "Instrument", "Injection date", "Inj. volume", "Location", "Acq. method",
  "Type", "Processing method", "Sample amount", "Manually modified", "Manuallymodified", "Signal",
] as const;

const HPLC_METADATA_FIELDS: Array<[string, string]> = [
  ["sample_name", "Sample name"],
  ["data_file", "Data file"],
  ["sequence_name", "Sequence Name"],
  ["project_name", "Project Name"],
  ["operator", "Operator"],
  ["instrument", "Instrument"],
  ["injection_volume", "Inj. volume"],
  ["injection_date", "Injection date"],
  ["location", "Location"],
  ["acquisition_method", "Acq. method"],
  ["type", "Type"],
  ["processing_method", "Processing method"],
  ["sample_amount", "Sample amount"],
  ["manually_modified", "Manually modified"],
  ["signal", "Signal"],
];

function hplcFacts(content: string): ParsedDocumentFact[] {
  const lines = content.replace(/\r\n/gu, "\n").split("\n").map((line) => line.trim()).filter(Boolean);
  const lookup = (label: string): { value: string; evidence: string; pageNumber?: number | undefined } | undefined => {
    // Native PDF text and OCR commonly flatten several `Label: value` pairs
    // onto one line. Parse that layout before falling back to line-oriented
    // extraction used by clean text exports.
    const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const stopLabels = HPLC_HEADER_LABELS
      .filter((candidate) => candidate !== label)
      .sort((left, right) => right.length - left.length)
      .map((candidate) => candidate.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
      .join("|");
    const inlinePattern = new RegExp(`${escapedLabel}\\s*[:：]\\s*(.*?)(?=\\s+(?:${stopLabels})\\s*[:：]|$)`, "iu");
    for (const line of lines) {
      const inline = inlinePattern.exec(line);
      const value = inline?.[1]?.trim();
      const evidence = inline?.[0]?.trim();
      if (value && evidence) {
        const offset = content.indexOf(value);
        return { value, evidence, ...(offset < 0 ? {} : { pageNumber: pageNumberAt(content, offset) }) };
      }
    }
    const normalizedLabel = label.toLocaleLowerCase().replace(/:$/u, "");
    const index = lines.findIndex((line) => line.toLocaleLowerCase().replace(/:$/u, "") === normalizedLabel);
    if (index < 0) return undefined;
    for (let next = index + 1; next < lines.length; next++) {
      const value = lines[next]!;
      if (value.toLocaleLowerCase().replace(/:$/u, "") === normalizedLabel) continue;
      const offset = content.indexOf(value);
      return { value, evidence: `${label}: ${value}`, ...(offset < 0 ? {} : { pageNumber: pageNumberAt(content, offset) }) };
    }
    return undefined;
  };
  // A product identity is valid only when the HPLC report labels it directly.
  // The sample identifier is deliberately not treated as a product name.
  const productName = lookup("Product name")?.value ?? lookup("Product")?.value;
  const sample = lookup("Sample name")?.value;
  const context = {
    factType: "quality_result" as const,
    ...(productName ? { productName } : {}),
    ...(sample ? { batchNo: sample } : {}),
    confidence: 0.98,
    status: "confirmed" as const,
  };
  const metadata = HPLC_METADATA_FIELDS.flatMap(([field, label]) => {
    const found = lookup(label) ?? (field === "manually_modified" ? lookup("Manuallymodified") : undefined);
    if (!found) return [];
    return [{
      ...context,
      field,
      ...found,
      ...(field === "injection_volume" ? { value: `${found.value} (unit not stated in report)` } : {}),
    }];
  });
  // Agents often preserve the report type in a requested field name (for
  // example "HPLC instrument"). Store that explicit retrieval key alongside
  // the report's canonical field without changing the underlying value.
  const hplcMetadataAliases = metadata.map((fact) => ({
    ...fact,
    field: `hplc_${fact.field}`,
  }));
  const injectionDateAliases = metadata
    .filter((fact) => fact.field === "injection_date")
    .map((fact) => ({ ...fact, field: "manufacturing_injection_date" }));
  const signal = metadata.find((fact) => fact.field === "signal");
  const wavelengthMatch = signal?.value.match(/Wavelength\s*=\s*(\d+(?:\.\d+)?)\s*nm/iu);
  const wavelength = wavelengthMatch?.[1] && signal ? {
    ...context,
    field: "wavelength",
    value: `${wavelengthMatch[1]} nm`,
    evidence: signal.evidence,
    ...(signal.pageNumber === undefined ? {} : { pageNumber: signal.pageNumber }),
  } : undefined;
  const wavelengthAliases = wavelength ? [{
    ...wavelength,
    field: "hplc_wavelength",
  }, {
    ...wavelength,
    field: "detection_wavelength",
  }] : [];
  const peaks = hplcPeakFacts(content, context);
  const mainPeak = [...peaks]
    .map((fact) => ({ fact, area: Number(/Area percent:\s*(\d+(?:\.\d+)?)/iu.exec(fact.value)?.[1] ?? "NaN") }))
    .filter((entry) => Number.isFinite(entry.area))
    .sort((left, right) => right.area - left.area)[0]?.fact;
  const overviewLines = [
    "HPLC report overview",
    ...metadata.map((fact) => `${fact.field}: ${fact.value}`),
    wavelength ? `wavelength: ${wavelength.value}` : undefined,
    `peak_count: ${peaks.length}`,
    mainPeak ? `main_peak: ${mainPeak.value}` : undefined,
  ].filter((line): line is string => Boolean(line));
  const overview = (metadata.length > 0 || peaks.length > 0) ? {
    ...context,
    field: "hplc",
    value: overviewLines.join("\n"),
    evidence: metadata.map((fact) => fact.evidence).join(" | "),
    ...(metadata[0]?.pageNumber === undefined ? {} : { pageNumber: metadata[0].pageNumber }),
  } : undefined;
  return [
    ...metadata,
    ...hplcMetadataAliases,
    ...injectionDateAliases,
    ...(wavelength ? [wavelength] : []),
    ...wavelengthAliases,
    ...(overview ? [overview] : []),
    ...peaks,
  ];
}

/** Parse normalized HPLC peak rows when the parser has retained table rows. */
function hplcPeakFacts(
  content: string,
  context: Omit<ParsedDocumentFact, "field" | "value" | "evidence">,
): ParsedDocumentFact[] {
  const header = /RT\s*\[?min\]?\s+Name\s+Width\s*\[?min\]?\s+Area\s+Height\s+Area\s*%/iu.exec(content);
  if (!header || header.index === undefined) return [];
  const block = content.slice(header.index + header[0].length).split(/\bSum\b/iu, 1)[0] ?? "";
  const rows = [...block.matchAll(/(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)/gu)];
  return rows.map((match, index) => {
    const [retentionTime, width, area, height, areaPercent] = match.slice(1);
    const evidence = match[0]!;
    const offset = (header.index ?? 0) + (match.index ?? 0);
    return {
      ...context,
      factType: "quality_result" as const,
      field: `hplc_peak_${index + 1}`,
      value: `Section: HPLC peak table\nItem: Peak ${index + 1}\nRetention time: ${retentionTime} min\nWidth: ${width} min\nArea: ${area}\nHeight: ${height}\nArea percent: ${areaPercent}%`,
      evidence,
      pageNumber: pageNumberAt(content, offset),
      confidence: 0.98,
      status: "confirmed" as const,
    };
  });
}

function linkHplcFactsToCoa(db: Db, facts: readonly ParsedDocumentFact[]): ParsedDocumentFact[] {
  const batchNo = facts.find((fact) => fact.field === "sample_name")?.batchNo;
  if (!batchNo) return [...facts];
  const identity = db.prepare(`SELECT product_code AS productCode, product_name AS productName, batch_no AS batchNo
    FROM knowledge_document_facts WHERE fact_type = 'quality_report' AND status = 'confirmed'
      AND lower(batch_no) = lower(?) AND (product_code IS NOT NULL OR product_name IS NOT NULL)
    ORDER BY id LIMIT 1`).get(batchNo) as { productCode: string | null; productName: string | null; batchNo: string | null } | undefined;
  if (!identity) return [...facts];
  return facts.map((fact) => ({
    ...fact,
    ...(identity.productCode ? { productCode: identity.productCode } : {}),
    ...(identity.productName ? { productName: identity.productName } : {}),
    ...(identity.batchNo ? { batchNo: identity.batchNo } : {}),
  }));
}

function catalogFacts(content: string): ParsedDocumentFact[] {
  const facts: ParsedDocumentFact[] = [];
  const matcher = /\b([A-Z]{2,}[A-Z0-9-]*\d+)\s+([A-Za-z][A-Za-z() +\-/]{2,60}?)\s+(\d+(?:\.\d+)?mg(?:\s*\*\s*\d+\s*vials?)?)/gu;
  for (const match of content.matchAll(matcher)) {
    const code = match[1]!;
    const name = match[2]!.replace(/\s+/gu, " ").trim();
    const spec = match[3]!.replace(/\s+/gu, " ").trim();
    facts.push({ factType: "product", productCode: code, productName: name, field: "specification", value: spec,
      evidence: match[0]!, confidence: 0.82, status: "needs_review", ...(match.index === undefined ? {} : { pageNumber: pageNumberAt(content, match.index) }) });
  }
  return facts;
}

export function analyzeDocument(title: string, content: string): DocumentAnalysis {
  const documentType = detectDocumentType(title, content);
  if (!content.trim()) return { documentType, extractionStatus: "failed", summary: "No extractable text was found.", facts: [] };
  if (documentType === "coa") {
    const facts = coaFacts(content);
    return {
      documentType,
      extractionStatus: facts.length >= 3 ? "ready" : "needs_review",
      summary: facts.length >= 3 ? `Extracted ${facts.length} COA fields.` : "COA fields need review.",
      facts,
    };
  }
  if (documentType === "hplc") {
    const facts = hplcFacts(content);
    return {
      documentType,
    extractionStatus: facts.some((fact) => fact.factType === "quality_result") ? "ready" : "needs_review",
    summary: facts.some((fact) => fact.factType === "quality_result") ? `Extracted ${facts.length} HPLC fields.` : "HPLC peak table could not be structurally extracted.",
      facts,
    };
  }
  if (documentType === "catalog") {
    const facts = catalogFacts(content);
    return {
      documentType,
      extractionStatus: facts.length ? "needs_review" : "needs_review",
      summary: facts.length ? `Extracted ${facts.length} product specification candidates for review.` : "Catalog table needs manual review.",
      facts,
    };
  }
  return { documentType, extractionStatus: "ready", summary: "General text is searchable.", facts: [] };
}

export function saveDocumentAnalysis(
  db: Db,
  documentId: number,
  sourceFilename: string | undefined,
  analysis: DocumentAnalysis,
  sourceType: "native_pdf" | "ocr_pdf" | "baidu_ocr_pdf" | "docx" | "text" | "manual" = "manual",
): void {
  const now = Date.now();
  db.transaction(() => {
    db.prepare(`INSERT INTO knowledge_document_analysis
      (document_id, document_type, extraction_status, source_filename, source_type, summary, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(document_id) DO UPDATE SET document_type = excluded.document_type,
        extraction_status = excluded.extraction_status, source_filename = excluded.source_filename,
        source_type = excluded.source_type, summary = excluded.summary, updated_at = excluded.updated_at`)
      .run(documentId, analysis.documentType, analysis.extractionStatus, sourceFilename ?? null, sourceType, analysis.summary, now, now);
    db.prepare("DELETE FROM knowledge_document_facts WHERE document_id = ?").run(documentId);
    const insert = db.prepare(`INSERT INTO knowledge_document_facts
      (document_id, fact_type, product_code, product_name, batch_no, field, value, evidence, page_number, confidence, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const storedFacts = analysis.documentType === "coa"
      ? [...analysis.facts, ...coaResultFacts(db, documentId, analysis.facts)]
      : analysis.documentType === "hplc"
        ? linkHplcFactsToCoa(db, analysis.facts)
        : analysis.facts;
    for (const fact of storedFacts) {
      insert.run(documentId, fact.factType, fact.productCode ?? null, fact.productName ?? null, fact.batchNo ?? null,
        fact.field, fact.value, fact.evidence, fact.pageNumber ?? null, fact.confidence, fact.status, now, now);
    }
  })();
}

/** Add safe metadata for documents imported before structured facts existed. */
export function backfillDocumentAnalyses(db: Db): number {
  const documents = db.prepare(`SELECT d.id, d.title, d.content
    FROM knowledge_documents d LEFT JOIN knowledge_document_analysis a ON a.document_id = d.id
    WHERE a.document_id IS NULL`).all() as Array<{ id: number; title: string; content: string }>;
  for (const document of documents) {
    saveDocumentAnalysis(db, document.id, undefined, analyzeDocument(document.title, document.content));
  }
  return documents.length;
}

/** Refresh deterministic COA/HPLC parsing without touching reviewed catalog facts. */
export function refreshQualityDocumentAnalyses(db: Db): number {
  const documents = db.prepare(`SELECT d.id, d.title, d.content FROM knowledge_documents d
    JOIN knowledge_document_analysis a ON a.document_id = d.id
    WHERE a.document_type IN ('coa', 'hplc')`).all() as Array<{ id: number; title: string; content: string }>;
  for (const document of documents) {
    saveDocumentAnalysis(db, document.id, undefined, analyzeDocument(document.title, document.content));
  }
  return documents.length;
}

export function listDocumentFacts(
  db: Db,
  input: { product?: string; batchNo?: string; factType?: DocumentFact["factType"] },
): DocumentFact[] {
  const conditions = ["f.status = 'confirmed'", "d.status = 'active'"];
  const values: unknown[] = [];
  if (input.product?.trim()) {
    conditions.push("(lower(f.product_code) = lower(?) OR lower(f.product_name) = lower(?))");
    values.push(input.product.trim(), input.product.trim());
  }
  if (input.batchNo?.trim()) {
    conditions.push("lower(f.batch_no) = lower(?)");
    values.push(input.batchNo.trim());
  }
  if (input.factType) {
    conditions.push("f.fact_type = ?");
    values.push(input.factType);
  }
  const rows = db.prepare(`SELECT f.id, f.document_id AS documentId, f.fact_type AS factType, f.product_code AS productCode,
    f.product_name AS productName, f.batch_no AS batchNo, f.field, f.value, f.evidence,
    f.page_number AS pageNumber, f.confidence, f.status, f.created_at AS createdAt, f.updated_at AS updatedAt
    FROM knowledge_document_facts f JOIN knowledge_documents d ON d.id = f.document_id
    WHERE ${conditions.join(" AND ")} ORDER BY f.confidence DESC, f.id`).all(...values) as DocumentFact[];
  return rows;
}

export function getDocumentAnalysis(db: Db, documentId: number): StoredDocumentAnalysis | undefined {
  return db.prepare(`SELECT document_id AS documentId, document_type AS documentType,
    extraction_status AS extractionStatus, source_filename AS sourceFilename, source_type AS sourceType, summary,
    created_at AS createdAt, updated_at AS updatedAt
    FROM knowledge_document_analysis WHERE document_id = ?`).get(documentId) as StoredDocumentAnalysis | undefined;
}

export function listDocumentFactsForReview(db: Db, documentId: number): DocumentFact[] {
  return db.prepare(`SELECT id, document_id AS documentId, fact_type AS factType, product_code AS productCode,
    product_name AS productName, batch_no AS batchNo, field, value, evidence,
    page_number AS pageNumber, confidence, status, created_at AS createdAt, updated_at AS updatedAt
    FROM knowledge_document_facts WHERE document_id = ? ORDER BY id`).all(documentId) as DocumentFact[];
}

export function confirmDocumentFacts(db: Db, documentId: number): number {
  const result = db.prepare(`UPDATE knowledge_document_facts SET status = 'confirmed', updated_at = ?
    WHERE document_id = ? AND status = 'needs_review'`).run(Date.now(), documentId);
  db.prepare(`UPDATE knowledge_document_analysis SET extraction_status = 'ready', updated_at = ?
    WHERE document_id = ? AND extraction_status = 'needs_review'`).run(Date.now(), documentId);
  return result.changes;
}

/** Documents with incomplete table/OCR extraction are never evidence for a customer answer. */
export function answerableDocumentIds(db: Db, documentIds: readonly number[]): Set<number> {
  if (!documentIds.length) return new Set();
  const marks = documentIds.map(() => "?").join(",");
  const rows = db.prepare(`SELECT d.id AS documentId FROM knowledge_documents d
    LEFT JOIN knowledge_document_analysis a ON a.document_id = d.id
    WHERE d.id IN (${marks}) AND (a.document_id IS NULL OR a.extraction_status = 'ready')`).all(...documentIds) as Array<{ documentId: number }>;
  return new Set(rows.map((row) => row.documentId));
}
