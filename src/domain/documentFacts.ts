
/**
 * 单据类型即 `document_templates.key`。内置四种如下,商家可以再配自己的
 * (成分表、尺码表…),所以这里是开放的字符串而不是联合类型。
 */
export type DocumentType = string;
export type ExtractionStatus = "ready" | "needs_review" | "failed";

export interface ParsedDocumentFact {
  /** 事实类别,取值由所属模板的 `fact_types` 声明 */
  factType: string;
  productCode?: string;
  productName?: string;
  /**
   * 这条事实描述的是商品的哪个切面。医药是 `{batch:"RET-26032001"}`,
   * 服装可能是 `{size:"L"}`,整个商品适用时为空。
   *
   * 取代原先写死的 `batch_no` 列 —— 那一列把「商品有批次」这个医药前提
   * 焊进了表结构。
   */
  scope?: Record<string, string>;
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
  sourceType: "native_pdf" | "ocr_pdf" | "baidu_ocr_pdf" | "doc" | "docx" | "text" | "manual";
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
    ...(batchNo ? { scope: { batch: batchNo } } : {}),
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
    ...(sample ? { scope: { batch: sample } } : {}),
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
