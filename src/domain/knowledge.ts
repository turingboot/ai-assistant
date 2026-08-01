import type { LegacySynchronousDatabase as Db } from "../db/database.js";
import { normalizeText, tokenizeForSearch } from "./faqSearch.js";
import type { EmbeddingProvider } from "./embeddings.js";
import type { SemanticIndex } from "./semanticIndex.js";

export type KnowledgeScope = "product" | "faq" | "general";

const COARSE_LIMIT = 60;
const RESULT_LIMIT = 3;
const MIN_CONFIDENCE = 0.12;
const RRF_K = 60;
const SEMANTIC_SCORE_WEIGHT = 0.14;

const KNOWLEDGE_SEARCH_ALIASES: ReadonlyArray<{
  pattern: RegExp;
  terms: readonly string[];
}> = [
  {
    pattern: /(?:质检|检测报告|检验报告|分析证书|\bcoa\b|\bhplc\b)/iu,
    terms: ["COA", "Certificate of Analysis", "Test Report"],
  },
];

export interface KnowledgeDocument {
  id: number;
  scope: KnowledgeScope;
  title: string;
  content: string;
  status: "active" | "disabled";
  updatedAt: number;
}

export interface KnowledgeHit {
  documentId: number;
  chunkId: number;
  title: string;
  content: string;
  score: number;
}

export interface KnowledgeSearchResult {
  status: "ok" | "low_confidence" | "conflict" | "empty";
  hits: KnowledgeHit[];
  reason?: string;
}

interface ChunkRow {
  chunkId: number;
  documentId: number;
  title: string;
  content: string;
}

interface KnowledgeChunk {
  content: string;
  tags: KnowledgeTag[];
  kind: string;
  sectionKey?: string;
  pageNumber?: number;
}

type KnowledgeTagType = "sku" | "model" | "report" | "batch" | "product" | "cas";

export interface KnowledgeTag {
  type: KnowledgeTagType;
  value: string;
}

function splitLongText(text: string, prefix: string): string[] {
  if (text.length <= 800) return [`${prefix}${text}`.trim()];
  const sentences = text.split(/(?<=[。！？.!?])\s*/u).filter(Boolean);
  const chunks: string[] = [];
  let current = prefix;
  for (const sentence of sentences) {
    if (current.length > prefix.length && current.length + sentence.length > 800) {
      chunks.push(current.trim());
      current = `${prefix}${sentence}`;
    } else {
      current += sentence;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

function isPageMarker(line: string): number | undefined {
  const match = /--\s*(\d+)\s+(?:of|\/)\s*\d+\s*--/iu.exec(line);
  return match?.[1] ? Number(match[1]) : undefined;
}

function isLikelyTableRow(line: string): boolean {
  if (/[|\t]/u.test(line)) return true;
  const columns = line.split(/\s{2,}/u).filter(Boolean);
  if (columns.length >= 2) return true;
  const numericTokens = line.match(/[-+]?\d+(?:[.,]\d+)?%?/gu)?.length ?? 0;
  return numericTokens >= 2 && line.length <= 240;
}

/**
 * OCR output is already rebuilt into visual rows by the OCR adapter. For an
 * unknown scanned document, preserve those rows and page boundaries instead of
 * flattening the whole document into one searchable block. COA still takes
 * the specialized path above.
 */
function buildScannedChunks(title: string, content: string): KnowledgeChunk[] {
  const rawLines = content.replace(/\r\n/g, "\n").split("\n");
  const pages: Array<{ pageNumber: number; lines: string[] }> = [];
  let current: { pageNumber: number; lines: string[] } | undefined;
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    const pageNumber = isPageMarker(line);
    if (pageNumber !== undefined) {
      if (current?.lines.length) pages.push(current);
      current = { pageNumber, lines: [] };
      continue;
    }
    if (!current) current = { pageNumber: 1, lines: [] };
    current.lines.push(rawLine);
  }
  if (current?.lines.length) pages.push(current);
  if (!pages.length) return [];

  const documentTags = extractDocumentTags(title, content);
  const productTags = documentTags.filter((tag) => tag.type === "product");
  const hasSingleProduct = productTags.length === 1;
  const chunks: KnowledgeChunk[] = [];

  for (const page of pages) {
    let heading = "";
    let buffer: string[] = [];
    let tableMode = false;
    const flush = () => {
      const body = buffer.join("\n").trim();
      if (!body) return;
      const prefix = [
        "Document type: scanned document",
        `Source page: ${page.pageNumber}`,
        heading ? `Section: ${heading}` : undefined,
      ].filter((value): value is string => Boolean(value)).join("\n");
      for (const part of splitLongText(body, `${prefix}\n`)) {
        const tagsForPart = documentTags.filter((tag) => tag.type !== "product" || hasSingleProduct || normalizeText(part).includes(normalizeText(tag.value)));
        chunks.push({
          content: part,
          tags: mergeTags(tagsForPart, extractTags(part)),
          kind: tableMode ? "scanned_table" : "scanned_section",
          ...(heading ? { sectionKey: heading } : {}),
          pageNumber: page.pageNumber,
        });
      }
      buffer = [];
      tableMode = false;
    };

    for (const rawLine of page.lines) {
      const line = rawLine.trim();
      if (!line) {
        flush();
        continue;
      }
      const tableRow = isLikelyTableRow(line);
      const candidateHeading = line.length <= 80 && !tableRow && !/[.!?。！？]$/u.test(line);
      if (candidateHeading && buffer.length) flush();
      if (candidateHeading) heading = line.replace(/[:：]$/u, "").trim();
      if (tableRow && buffer.length && !tableMode) flush();
      tableMode ||= tableRow;
      buffer.push(line);
    }
    flush();
  }
  return chunks;
}

export interface HplcChunkIdentity {
  productName?: string;
  productCode?: string;
  sampleId?: string;
  reportId?: string;
  signal?: string;
}

const HPLC_IDENTITY_LABELS = [
  "Product name", "Product", "Sample name", "Data file", "Sequence Name",
  "Project Name", "Operator", "Instrument", "Injection date", "Inj. volume",
  "Location", "Acq. method", "Type", "Processing method", "Sample amount",
  "Manually modified", "Manuallymodified", "Signal",
] as const;

const HPLC_STRUCTURED_FIELDS: Array<[string, string, readonly string[]]> = [
  ["data_file", "Data file", ["data file"]],
  ["sequence_name", "Sequence Name", ["sequence name"]],
  ["project_name", "Project Name", ["project name"]],
  ["sample_name", "Sample name", ["sample name", "sample id"]],
  ["operator", "Operator", ["operator"]],
  ["instrument", "Instrument", ["instrument", "equipment", "device", "\u4eea\u5668", "\u8bbe\u5907"]],
  ["injection_date", "Injection date", ["injection date"]],
  ["injection_volume", "Inj. volume", ["injection volume", "inj volume", "\u8fdb\u6837\u4f53\u79ef"]],
  ["location", "Location", ["location"]],
  ["acquisition_method", "Acq. method", ["acquisition method", "acq method"]],
  ["type", "Type", ["type"]],
  ["processing_method", "Processing method", ["processing method"]],
  ["sample_amount", "Sample amount", ["sample amount"]],
  ["manually_modified", "Manually modified", ["manually modified", "manual integration"]],
  ["signal", "Signal", ["signal"]],
];

function hplcField(content: string, label: string): string | undefined {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const stopLabels = HPLC_IDENTITY_LABELS.filter((candidate) => candidate !== label)
    .sort((left, right) => right.length - left.length)
    .map((candidate) => candidate.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join("|");
  const inline = new RegExp(`(?:^|\\n|\\s)${escaped}\\s*[:\\uFF1A]\\s*(.*?)(?=\\s+(?:${stopLabels})\\s*[:\\uFF1A]|\\n|$)`, "iu").exec(content)?.[1]?.trim();
  if (inline) return inline;
  const lines = content.replace(/\r\n/gu, "\n").split("\n").map((line) => line.trim()).filter(Boolean);
  const position = lines.findIndex((line) => line.toLocaleLowerCase().replace(/[:\uFF1A]$/u, "") === label.toLocaleLowerCase());
  if (position >= 0) return lines[position + 1]?.trim();
  return label === "Manually modified" ? hplcField(content, "Manuallymodified") : undefined;
}

function hplcIdentity(title: string, content: string): HplcChunkIdentity {
  const productName = hplcField(content, "Product name") ?? hplcField(content, "Product");
  const sampleId = hplcField(content, "Sample name");
  const signal = hplcField(content, "Signal");
  const reportId = /\b[A-Z]{2,10}-\d{6,}(?:-\d{1,4})?\b/u.exec(`${title}\n${content}`)?.[0];
  return {
    ...(productName ? { productName } : {}),
    ...(sampleId ? { sampleId } : {}),
    ...(reportId ? { reportId } : {}),
    ...(signal ? { signal } : {}),
  };
}

export function renderHplcChunkContext(identity: HplcChunkIdentity, pageNumber?: number): string {
  return [
    "Document type: HPLC report",
    identity.productName ? `Product: ${identity.productName}` : undefined,
    identity.productCode ? `Product code: ${identity.productCode}` : undefined,
    identity.sampleId ? `Sample ID: ${identity.sampleId}` : undefined,
    identity.reportId ? `Report ID: ${identity.reportId}` : undefined,
    identity.signal ? `Signal: ${identity.signal}` : undefined,
    pageNumber ? `Source page: ${pageNumber}` : undefined,
  ].filter((value): value is string => Boolean(value)).join("\n");
}

export function withHplcChunkContext(content: string, identity: HplcChunkIdentity, pageNumber?: number): string {
  const context = /^Document type: HPLC report\n(?:(?:Product|Product code|Sample ID|Report ID|Signal|Source page):[^\n]*\n)*/u.exec(content)?.[0] ?? "";
  const existing = (label: string): string | undefined => new RegExp(`^${label}:\\s*(.+)$`, "mu").exec(context)?.[1]?.trim();
  const merged: HplcChunkIdentity = {
    ...(identity.productName ?? existing("Product") ? { productName: identity.productName ?? existing("Product") } : {}),
    ...(identity.productCode ?? existing("Product code") ? { productCode: identity.productCode ?? existing("Product code") } : {}),
    ...(identity.sampleId ?? existing("Sample ID") ? { sampleId: identity.sampleId ?? existing("Sample ID") } : {}),
    ...(identity.reportId ?? existing("Report ID") ? { reportId: identity.reportId ?? existing("Report ID") } : {}),
    ...(identity.signal ?? existing("Signal") ? { signal: identity.signal ?? existing("Signal") } : {}),
  };
  const body = content.slice(context.length).trim();
  return [renderHplcChunkContext(merged, pageNumber), body].filter(Boolean).join("\n");
}

function hplcPages(content: string): Array<{ pageNumber: number; content: string }> {
  const pages: Array<{ pageNumber: number; content: string }> = [];
  let pageNumber = 1;
  let lines: string[] = [];
  for (const rawLine of content.replace(/\r\n/gu, "\n").split("\n")) {
    const marker = isPageMarker(rawLine.trim());
    if (marker !== undefined) {
      const body = lines.join("\n").trim();
      if (body) pages.push({ pageNumber, content: body });
      pageNumber = marker;
      lines = [];
      continue;
    }
    lines.push(rawLine);
  }
  const body = lines.join("\n").trim();
  if (body) pages.push({ pageNumber, content: body });
  return pages.length > 0 ? pages : [{ pageNumber: 1, content: content.trim() }];
}

function isHplcReport(title: string, content: string): boolean {
  return /\bhplc\b|chromatogram|chromatography|single\s+injection\s+report|retention\s+time|\bRT\s*\[?min\]?|area\s*%/iu.test(`${title}\n${content}`);
}

interface HplcPeakRow {
  index: number;
  retentionTime: string;
  width: string;
  area: string;
  height: string;
  areaPercent: string;
}

function hplcPeakRows(content: string): HplcPeakRow[] {
  const header = /RT\s*\[?min\]?\s+Name\s+Width\s*\[?min\]?\s+Area\s+Height\s+Area\s*%/iu.exec(content);
  if (!header || header.index === undefined) return [];
  const block = content.slice(header.index + header[0].length).split(/\bSum\b/iu, 1)[0] ?? "";
  return [...block.matchAll(/(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)/gu)]
    .map((match, index) => ({
      index: index + 1,
      retentionTime: match[1]!,
      width: match[2]!,
      area: match[3]!,
      height: match[4]!,
      areaPercent: match[5]!,
    }));
}

function buildStructuredHplcChunks(
  identity: HplcChunkIdentity,
  page: { pageNumber: number; content: string },
  tags: KnowledgeTag[],
): KnowledgeChunk[] {
  const fields = HPLC_STRUCTURED_FIELDS.flatMap(([key, label, aliases]) => {
    const value = hplcField(page.content, label);
    return value ? [{ key, label, aliases, value }] : [];
  });
  const signal = fields.find((field) => field.key === "signal");
  const wavelength = signal?.value.match(/Wavelength\s*=\s*(\d+(?:\.\d+)?)\s*nm/iu)?.[1];
  const peaks = hplcPeakRows(page.content);
  const mainPeak = [...peaks].sort((left, right) => Number(right.areaPercent) - Number(left.areaPercent))[0];
  const context = renderHplcChunkContext(identity, page.pageNumber);
  const withContext = (body: string) => `${context}\n${body}`;
  const overviewLines = [
    "HPLC structured overview",
    ...fields.map((field) => `${field.key}: ${field.value}`),
    wavelength ? `wavelength: ${wavelength} nm` : undefined,
    `peak_count: ${peaks.length}`,
    mainPeak ? `main_peak: Peak ${mainPeak.index}; retention_time: ${mainPeak.retentionTime} min; area: ${mainPeak.area}; height: ${mainPeak.height}; area_percent: ${mainPeak.areaPercent}%` : undefined,
  ].filter((line): line is string => Boolean(line));
  const chunks: KnowledgeChunk[] = overviewLines.length > 1 ? [{
    content: withContext(overviewLines.join("\n")),
    tags,
    kind: "hplc_report",
    sectionKey: `overview_page_${page.pageNumber}`,
    pageNumber: page.pageNumber,
  }] : [];
  for (const field of fields) {
    chunks.push({
      content: withContext([
        `HPLC field: ${field.key}`,
        `Source label: ${field.label}`,
        `Aliases: ${field.aliases.join("; ")}`,
        `Value: ${field.value}`,
      ].join("\n")),
      tags,
      kind: "hplc_report",
      sectionKey: `${field.key}_page_${page.pageNumber}`,
      pageNumber: page.pageNumber,
    });
  }
  if (wavelength) {
    chunks.push({
      content: withContext([
        "HPLC field: wavelength",
        "Aliases: wavelength; detection wavelength; \u6ce2\u957f; \u68c0\u6d4b\u6ce2\u957f",
        `Value: ${wavelength} nm`,
        `Signal: ${signal?.value ?? ""}`,
      ].join("\n")),
      tags,
      kind: "hplc_report",
      sectionKey: `wavelength_page_${page.pageNumber}`,
      pageNumber: page.pageNumber,
    });
  }
  for (const peak of peaks) {
    chunks.push({
      content: withContext([
        `HPLC field: hplc_peak_${peak.index}`,
        `Aliases: Peak ${peak.index}; peak ${peak.index}; \u7b2c${peak.index}\u5cf0`,
        `Retention time: ${peak.retentionTime} min`,
        `Width: ${peak.width} min`,
        `Area: ${peak.area}`,
        `Height: ${peak.height}`,
        `Area percent: ${peak.areaPercent}%`,
      ].join("\n")),
      tags,
      kind: "hplc_report",
      sectionKey: `peak_${peak.index}_page_${page.pageNumber}`,
      pageNumber: page.pageNumber,
    });
  }
  return chunks;
}

function buildHplcChunks(title: string, content: string): KnowledgeChunk[] {
  const identity = hplcIdentity(title, content);
  const identityTags: KnowledgeTag[] = [];
  if (identity.productName) identityTags.push({ type: "product", value: identity.productName.toUpperCase() });
  if (identity.productCode) identityTags.push({ type: "product", value: identity.productCode.toUpperCase() });
  if (identity.sampleId) identityTags.push({ type: "batch", value: identity.sampleId.toUpperCase() });
  if (identity.reportId) identityTags.push({ type: "report", value: identity.reportId.toUpperCase() });
  const tags = mergeTags(
    extractDocumentTags(title, content),
    identityTags,
  );
  return hplcPages(content).flatMap((page) => {
    const sourceChunks = splitLongText(
      page.content,
      `${renderHplcChunkContext(identity, page.pageNumber)}\n`,
    ).map((chunk, index) => ({
      content: chunk,
      tags,
      kind: "hplc_report",
      sectionKey: `source_page_${page.pageNumber}_${index + 1}`,
      pageNumber: page.pageNumber,
    }));
    return [...sourceChunks, ...buildStructuredHplcChunks(identity, page, tags)];
  });
}

/** Preserve headings, numbered clauses, and table-like rows before using a size window. */
export function extractTags(content: string): KnowledgeChunk["tags"] {
  const tags = new Map<string, KnowledgeTag>();
  const matcher = /(?:SKU|产品编码|货号|型号)\s*[:：#]?\s*([A-Za-z0-9][A-Za-z0-9_-]{1,63})/giu;
  for (const match of content.matchAll(matcher)) {
    const value = match[1]?.toUpperCase();
    if (!value) continue;
    const type = /^SKU/iu.test(match[0] ?? "") || /产品编码|货号/u.test(match[0] ?? "") ? "sku" : "model";
    tags.set(`${type}:${value}`, { type, value });
  }
  return [...tags.values()];
}

export function extractDocumentTags(title: string, content: string): KnowledgeTag[] {
  const tags = new Map<string, KnowledgeTag>();
  const add = (type: KnowledgeTagType, value: string | undefined) => {
    const normalized = value?.trim().toUpperCase();
    if (normalized) tags.set(`${type}:${normalized}`, { type, value: normalized });
  };
  const source = `${title}\n${content}`;
  for (const match of source.matchAll(/\b[A-Z]{2,10}-\d{6,}(?:-\d{1,4})?\b/gu)) add("report", match[0]);
  for (const match of source.matchAll(/(?:Batch|Lot)\s*(?:No\.?|Number)\s*[:：#]?\s*([A-Za-z0-9][A-Za-z0-9_-]{1,63})/giu)) add("batch", match[1]);
  for (const match of source.matchAll(/Product\s*(?:No\.?|Number)\s*[:：#]?\s*([A-Za-z0-9][A-Za-z0-9_-]{1,63})/giu)) add("product", match[1]);
  for (const match of source.matchAll(/^\s*Product\s+([A-Za-z][A-Za-z0-9 +%/.-]{2,80}?)(?=\s+(?:CAS|Product\s+No|Batch)|$)/gimu)) add("product", match[1]);
  // Plain-text catalogs often identify an item as "SKU / Product name (spec)"
  // rather than using a Markdown heading or a "Product:" label.
  for (const match of source.matchAll(/^\s*(?:[A-Za-z0-9][A-Za-z0-9_-]{1,63}\s*\/\s*)([A-Za-z0-9][A-Za-z0-9 +%/.-]{2,80}?)(?=\s*[（(])/gmu)) add("product", match[1]);
  for (const match of source.matchAll(/^\s*##\s+([^\n#]{3,80})\s*$/gmu)) {
    if (!/(?:规则|业务|问答|说明|注意)/u.test(match[1] ?? "")) add("product", match[1]);
  }
  for (const match of source.matchAll(/CAS\s*(?:No\.?)?\s*[:：#]?\s*([0-9-]{5,})/giu)) add("cas", match[1]);
  return [...tags.values()];
}

export function mergeTags(...groups: KnowledgeTag[][]): KnowledgeTag[] {
  const tags = new Map<string, KnowledgeTag>();
  for (const group of groups) for (const tag of group) tags.set(`${tag.type}:${tag.value}`, tag);
  return [...tags.values()];
}

interface CoaIdentity {
  productName?: string;
  productCode?: string;
  batchNo?: string;
  reportNo?: string;
  casNo?: string;
}

function coaIdentity(title: string, content: string): CoaIdentity {
  const source = `${title}\n${content}`;
  const capture = (pattern: RegExp): string | undefined => pattern.exec(source)?.[1]?.replace(/\s+/gu, " ").trim();
  const productName = capture(/Product\s+([A-Za-z][A-Za-z0-9() +\-/]{2,80}?)(?=\s+(?:CAS|Product\s+No|Molecular|Batch)|$)/imu);
  const productCode = capture(/Product\s+No\.?\s*[:：]?\s*([A-Za-z0-9_-]{2,64})/iu);
  const batchNo = capture(/(?:Batch|Lot)\s*(?:No\.?|Number)?\s*[:：]?\s*([A-Za-z0-9][A-Za-z0-9_-]{1,63})/iu);
  const reportNo = capture(/\b([A-Z]{2,10}-\d{6,}(?:-\d{1,4})?)\b/u);
  const casNo = capture(/CAS\s*(?:No\.?)?\s*[:：]?\s*([0-9-]{5,})/iu);
  return {
    ...(productName ? { productName } : {}),
    ...(productCode ? { productCode } : {}),
    ...(batchNo ? { batchNo } : {}),
    ...(reportNo ? { reportNo } : {}),
    ...(casNo ? { casNo } : {}),
  };
}

function coaPrefix(identity: CoaIdentity, pageNumber?: number): string {
  return [
    "Document type: COA",
    identity.productName ? `Product: ${identity.productName}` : undefined,
    identity.productCode ? `Product code: ${identity.productCode}` : undefined,
    identity.batchNo ? `Batch no.: ${identity.batchNo}` : undefined,
    identity.reportNo ? `Report no.: ${identity.reportNo}` : undefined,
    identity.casNo ? `CAS no.: ${identity.casNo}` : undefined,
    pageNumber ? `Source page: ${pageNumber}` : undefined,
  ].filter((value): value is string => Boolean(value)).join("\n");
}

function pageMarker(line: string): number | undefined {
  return /--\s*(\d+)\s+(?:of|\/)\s*\d+\s*--/iu.exec(line)?.[1] ? Number(/--\s*(\d+)/u.exec(line)?.[1]) : undefined;
}

function isCoaItemStart(line: string): boolean {
  return /^(?:Appearance|Solubility|Solution\s+clarity|Identification|Mass\s*spectrum|Amino\s+acid\s+content|Related\s+substances|Purity(?:\s*\(HPLC\))?|pH|Acid\s+group\s+ions|Trifluoroacetate|Acetate\s+ion|Water\s+content|Sodium\s+ion|High\s+molecular\s+protein|Peptide\s+content|Oligomer|Residual\s+solvent|Bacterial\s+endotoxins|Microbial\s+(?:limits|Limits)|Total\s+aerobic|Mould\s*&\s*Yeast|Assay|Storage|Conclusion)\b/iu.test(line);
}

const COA_ITEM_LABELS = [
  "Solution clarity and color", "Amino acid content", "Related substances(HPLC)",
  "Related substances", "Purity(HPLC)", "Acid group ions", "Mass spectrum",
  "Water content(KF)", "Bacterial endotoxins", "Total aerobic bacteria",
  "Residual solvent", "Peptide content", "Microbial Limits", "Sodium ion", "High molecular protein",
  "Acetate ion", "Trifluoroacetate ion", "Appearance", "Solubility", "Identification",
  "Oligomer", "Assay", "Storage", "Conclusion", "pH",
] as const;

function coaItemAndRemainder(line: string): { item: string; remainder: string } {
  const normalized = line.replace(/\s+/gu, " ").trim();
  const item = [...COA_ITEM_LABELS]
    .sort((left, right) => right.length - left.length)
    .find((label) => normalized.toLocaleLowerCase().startsWith(label.toLocaleLowerCase()));
  return item
    ? { item, remainder: normalized.slice(item.length).trim() }
    : { item: normalized, remainder: "" };
}

function numericConclusion(specification: string, result: string): string | undefined {
  const observed = Number(/[-+]?\d+(?:\.\d+)?/u.exec(result)?.[0]);
  if (!Number.isFinite(observed)) return undefined;
  const range = /([-+]?\d+(?:\.\d+)?)\s*%?\s*(?:~|～|〜|to|-)\s*([-+]?\d+(?:\.\d+)?)/iu.exec(specification);
  if (range) return observed >= Number(range[1]) && observed <= Number(range[2]) ? "Conforms" : "Does not conform";
  const tolerance = /([-+]?\d+(?:\.\d+)?)\s*±\s*([-+]?\d+(?:\.\d+)?)/u.exec(specification);
  if (tolerance) return Math.abs(observed - Number(tolerance[1])) <= Number(tolerance[2]) ? "Conforms" : "Does not conform";
  const limit = /\b(NMT|NLT)\s*([-+]?\d+(?:\.\d+)?)/iu.exec(specification);
  if (!limit) return undefined;
  return limit[1]!.toUpperCase() === "NMT"
    ? observed <= Number(limit[2]) ? "Conforms" : "Does not conform"
    : observed >= Number(limit[2]) ? "Conforms" : "Does not conform";
}

/** Turn simple COA table rows into a stable item/specification/result/conclusion template. */
function formatCoaTestResult(text: string): string {
  const lines = text.split("\n").map((line) => line.replace(/\s+/gu, " ").trim()).filter(Boolean);
  const first = coaItemAndRemainder(lines[0] ?? "");
  // This is a nested table with many independent specifications and observations.
  // Its established formatter in the answer layer preserves every amino-acid row.
  if (first.item === "Amino acid content") return text;
  const values = [first.remainder, ...lines.slice(1)].filter(Boolean);
  let specification: string | undefined;
  let result: string | undefined;
  const combined = values.join(" ");
  const directConformance = /\b(conforms|complies|pass(?:ed)?)\b/iu.exec(combined)?.[1];

  if (values.length === 2) {
    [specification, result] = values;
  } else if (values.length === 1) {
    const explicitResult = /^(.*(?:~|～|〜|to|-|±).*?)\s+(N\.D\.|[-+]?\d+(?:\.\d+)?\s*(?:%|ppm|mg\/ml|EU\/mg)?|conforms|complies|pass(?:ed)?)$/iu.exec(combined);
    if (explicitResult) {
      specification = explicitResult[1]!.trim();
      result = explicitResult[2]!.trim();
    }
    const range = /((?:(?:NMT|NLT)\s*)?\d+(?:\.\d+)?\s*(?:~|～|〜|to|-)\s*\d+(?:\.\d+)?\s*%?)(?:\s+(.+))?/iu.exec(combined)
      ?? /((?:NMT|NLT)\s*\d+(?:\.\d+)?\s*(?:%|ppm|mg\/ml|EU\/mg)?)(?:\s+(.+))?/iu.exec(combined)
      ?? /(\d+(?:\.\d+)?\s*[±+-]\s*\d+(?:\.\d+)?)(?:\s+(.+))?/u.exec(combined);
    if (!specification && range) {
      specification = range[1]!.trim();
      result = range[2]?.trim();
    } else if (directConformance) {
      specification = combined.replace(/\b(conforms|complies|pass(?:ed)?)\b/iu, "").trim() || undefined;
      result = directConformance;
    }
  }

  const conclusion = directConformance
    ? "Conforms"
    : specification && result ? numericConclusion(specification, result) : undefined;
  return [
    first.item,
    `Specification: ${specification ?? "not reliably extracted"}`,
    `Result: ${result ?? "not reliably extracted"}`,
    `Conclusion: ${conclusion ?? "not determined from the source"}`,
    `Source evidence: ${text.replace(/\s+/gu, " ").trim()}`,
  ].join("\n");
}

function splitCoaSourceBlocks(lines: readonly { text: string; pageNumber?: number }[], maxLength = 650): Array<{ text: string; pageNumber?: number }> {
  const blocks: Array<{ text: string; pageNumber?: number }> = [];
  let current: string[] = [];
  let currentPage: number | undefined;
  let length = 0;
  const flush = () => {
    const text = current.join("\n").trim();
    if (text) blocks.push({ text, ...(currentPage ? { pageNumber: currentPage } : {}) });
    current = [];
    length = 0;
  };
  for (const line of lines) {
    const nextLength = length + line.text.length + (current.length ? 1 : 0);
    if (current.length && (nextLength > maxLength || (line.pageNumber && line.pageNumber !== currentPage))) flush();
    if (!current.length) currentPage = line.pageNumber;
    current.push(line.text);
    length += line.text.length + 1;
  }
  flush();
  return blocks;
}

/**
 * COA tables are supplier-controlled. We create useful item-level sections,
 * but retain the complete table as overlapping source blocks so a format
 * change can never silently discard a test row from retrieval.
 */
function buildCoaChunks(title: string, content: string): KnowledgeChunk[] {
  const identity = coaIdentity(title, content);
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const markerIndex = lines.findIndex((line) => /(?:\[?ITEMS\]?|ITEMS\s+SPECIFICATIONS\s+RESULTS)/iu.test(line));
  const firstBodyLine = markerIndex >= 0
    ? markerIndex + 1
    : (() => {
      const blank = lines.findIndex((line, index) => index > 0 && !line.trim());
      return blank >= 0 ? blank + 1 : Math.min(lines.length, 18);
    })();
  const headerLines = lines.slice(0, markerIndex >= 0 ? markerIndex : firstBodyLine)
    .map((line) => line.trim()).filter(Boolean);
  const tableLines = lines.slice(firstBodyLine)
    .map((line) => line.trim()).filter(Boolean);
  const documentTags = extractDocumentTags(title, content);
  const tags = mergeTags(documentTags, identity.productCode ? [{ type: "product", value: identity.productCode.toUpperCase() }] : []);
  const chunks: KnowledgeChunk[] = [];
  const header = [coaPrefix(identity), ...headerLines].filter(Boolean).join("\n").trim();
  if (header) chunks.push({ content: header, tags, kind: "coa_header", sectionKey: "header" });

  let pageNumber: number | undefined;
  let section: string[] = [];
  let sectionNumber = 0;
  const flushSection = () => {
    const text = section.join("\n").trim();
    if (!text) return;
    sectionNumber++;
    const sectionKey = text.split("\n", 1)[0]!.replace(/[^A-Za-z0-9]+/gu, "_").replace(/^_|_$/gu, "").toLowerCase() || `item_${sectionNumber}`;
    chunks.push({
      content: `${coaPrefix(identity, pageNumber)}\nTest item:\n${formatCoaTestResult(text)}`,
      tags: mergeTags(tags, extractTags(text)),
      kind: "coa_test_result",
      sectionKey,
      ...(pageNumber ? { pageNumber } : {}),
    });
    section = [];
  };
  const sourceLines: Array<{ text: string; pageNumber?: number }> = [];
  for (const line of tableLines) {
    const marker = pageMarker(line);
    if (marker) {
      flushSection();
      pageNumber = marker;
      continue;
    }
    sourceLines.push({ text: line, ...(pageNumber ? { pageNumber } : {}) });
    if (section.length && isCoaItemStart(line)) flushSection();
    section.push(line);
  }
  flushSection();
  for (const [index, block] of splitCoaSourceBlocks(sourceLines).entries()) {
    chunks.push({
      content: `${coaPrefix(identity, block.pageNumber)}\nCOA source table (verbatim):\n${block.text}`,
      tags,
      kind: "coa_source",
      sectionKey: `source_${index + 1}`,
      ...(block.pageNumber ? { pageNumber: block.pageNumber } : {}),
    });
  }
  return chunks;
}

/**
 * COA records prepared from a visually verified source are already normalized
 * into one Markdown section per data point. Preserve that one-to-one shape
 * instead of sending it through the supplier-table heuristic above.
 */
function buildStructuredCoaMarkdownChunks(title: string, content: string): KnowledgeChunk[] {
  const identity = coaIdentity(title, content);
  const chunks: KnowledgeChunk[] = [];
  const sections = content.trim().split(/(?=^###\s+【COA )/mu).filter(Boolean);
  const documentTags = extractDocumentTags(title, content);
  const field = (label: string): string | undefined => new RegExp(`^- ${label}：[\\s]*(.+)$`, "mu").exec(content)?.[1]?.trim();
  const structuredTags: KnowledgeTag[] = [
    ["product", field("产品名称 \\(Product\\)")],
    ["batch", field("批次号 \\(Batch No\\.\\)")],
    ["report", field("报告编号 \\(Report No\\.\\)")],
    ["cas", field("CAS No\\.")],
  ].flatMap(([type, value]) => value && value !== "N/A" ? [{ type: type as KnowledgeTagType, value: value.toUpperCase() }] : []);
  const tags = mergeTags(documentTags, structuredTags, identity.productCode ? [{ type: "product", value: identity.productCode.toUpperCase() }] : []);
  for (const section of sections) {
    const heading = /^###\s+([^\n]+)/u.exec(section)?.[1] ?? "";
    const item = /- 【ITEMS】：([^\n]+)/u.exec(section)?.[1]?.trim();
    const kind = heading.includes("表头") ? "coa_header"
      : heading.includes("索引") ? "coa_index"
        : "coa_test_result";
    chunks.push({
      content: section.trim(),
      tags: mergeTags(tags, extractTags(section)),
      kind,
      sectionKey: item?.replace(/[^A-Za-z0-9]+/gu, "_").replace(/^_|_$/gu, "").toLowerCase() || kind,
    });
  }
  return chunks;
}

export function buildChunks(title: string, content: string): KnowledgeChunk[] {
  if (/^###\s+【COA 表头与基本信息】/mu.test(content)) return buildStructuredCoaMarkdownChunks(title, content);
  if (/certificate\s+of\s+analysis|\bcoa\b/iu.test(`${title}\n${content}`)) return buildCoaChunks(title, content);
  if (isHplcReport(title, content)) return buildHplcChunks(title, content);
  if (/--\s*\d+\s+(?:of|\/)\s*\d+\s*--/iu.test(content)) return buildScannedChunks(title, content);
  const rawLines = content.replace(/\r\n/g, "\n").split("\n");
  const lines: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!.trim();
    if (/^(?:问题|问|Q|Question)\s*[:：]/iu.test(line)) {
      let next = i + 1;
      while (next < rawLines.length && !rawLines[next]!.trim()) next++;
      const answer = rawLines[next]?.trim() ?? "";
      if (/^(?:答案|答|A|Answer)\s*[:：]/iu.test(answer)) {
        lines.push(`${line}\n${answer}`);
        i = next;
        continue;
      }
    }
    lines.push(rawLines[i]!);
  }
  const chunks: string[] = [];
  let heading = "";
  let buffer: string[] = [];
  const flush = () => {
    const text = buffer.join("\n").trim();
    if (text) chunks.push(...splitLongText(text, heading ? `${heading}\n` : ""));
    buffer = [];
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    const isHeading = /^#{1,6}\s+|^(?:第[一二三四五六七八九十\d]+[章节条]|\d+(?:\.\d+)*[.、])\s*/u.test(line) || (line.length < 48 && /[:：]$/u.test(line));
    const isTableRow = /(?:SKU|产品编码|货号|型号|价格|单价|数量)/iu.test(line) && /[;|\t]/u.test(line);
    if (isHeading) {
      flush();
      heading = line.replace(/[:：]$/u, "");
    }
    if (isTableRow) {
      flush();
      chunks.push(`${heading ? `${heading}\n` : ""}${line}`);
    } else {
      buffer.push(line);
    }
  }
  flush();
  const parts = chunks.length > 0 ? chunks : [content.trim()];
  const documentTags = extractDocumentTags(title, content);
  const productTags = documentTags.filter((tag) => tag.type === "product");
  const hasSingleProduct = productTags.length === 1;
  return parts.map((part) => {
    const tagsForPart = documentTags.filter((tag) => tag.type !== "product" || hasSingleProduct || normalizeText(part).includes(normalizeText(tag.value)));
    return { content: part, tags: mergeTags(tagsForPart, extractTags(part)), kind: "section" };
  });
}

function cosine(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0;
  let left = 0;
  let right = 0;
  for (const value of a.values()) left += value * value;
  for (const value of b.values()) right += value * value;
  if (!left || !right) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const [term, value] of small) dot += value * (large.get(term) ?? 0);
  return dot / Math.sqrt(left * right);
}

function vector(text: string, idf: Map<string, number>, fallback: number): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokenizeForSearch(text)) counts.set(token, (counts.get(token) ?? 0) + 1);
  return new Map([...counts].map(([term, count]) => [term, (1 + Math.log(count)) * (idf.get(term) ?? fallback)]));
}

function rankRrf(target: Map<number, number>, ids: number[]): void {
  ids.forEach((id, index) => target.set(id, (target.get(id) ?? 0) + 1 / (RRF_K + index + 1)));
}

function expandKnowledgeSearchTerms(searchTerms: readonly string[]): string[] {
  const terms = searchTerms.map((term) => term.trim()).filter(Boolean);
  const expanded = new Set(terms);
  for (const term of terms) {
    for (const alias of KNOWLEDGE_SEARCH_ALIASES) {
      if (alias.pattern.test(term)) {
        alias.terms.forEach((value) => expanded.add(value));
      }
    }
  }
  return [...expanded];
}

function normalizeQueryEmbeddings(
  queryEmbeddings: readonly number[] | readonly (readonly number[])[] | undefined,
): readonly (readonly number[])[] {
  if (!queryEmbeddings?.length) return [];
  return typeof queryEmbeddings[0] === "number"
    ? [queryEmbeddings as readonly number[]]
    : queryEmbeddings as readonly (readonly number[])[];
}

function semanticSimilarity(distance: number): number {
  // sqlite-vec returns a non-negative distance. This bounded transform keeps
  // the score comparable with lexical cosine similarity across vector metrics.
  return 1 / (1 + Math.max(0, distance));
}

export function importKnowledgeDocument(
  db: Db,
  input: { scope: KnowledgeScope; title: string; content: string },
  semanticIndex?: SemanticIndex,
): number {
  const title = input.title.trim();
  const content = input.content.trim();
  if (!title || !content) throw new Error("资料名称和内容不能为空");
  const now = Date.now();
  const existing = db.prepare("SELECT id FROM knowledge_documents WHERE scope = ? AND title = ?").get(input.scope, title) as { id: number } | undefined;
  const id = existing?.id ?? Number(db.prepare("INSERT INTO knowledge_documents (scope, title, content, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)").run(input.scope, title, content, now, now).lastInsertRowid);
  if (existing) {
    semanticIndex?.removeByDocument(id);
    db.prepare("UPDATE knowledge_documents SET content = ?, status = 'active', updated_at = ? WHERE id = ?").run(content, now, id);
    db.prepare("DELETE FROM knowledge_chunks WHERE document_id = ?").run(id);
  }
  const insertChunk = db.prepare(`INSERT INTO knowledge_chunks
    (document_id, chunk_index, chunk_kind, section_key, page_number, content)
    VALUES (?, ?, ?, ?, ?, ?)`);
  const insertTerm = db.prepare("INSERT OR IGNORE INTO knowledge_chunk_terms (chunk_id, term) VALUES (?, ?)");
  const insertTag = db.prepare("INSERT OR IGNORE INTO knowledge_chunk_tags (chunk_id, tag_type, tag_value) VALUES (?, ?, ?)");
  buildChunks(title, content).forEach((chunk, index) => {
    const chunkId = Number(insertChunk.run(id, index, chunk.kind, chunk.sectionKey ?? null, chunk.pageNumber ?? null, chunk.content).lastInsertRowid);
    for (const term of new Set([...tokenizeForSearch(title), ...tokenizeForSearch(chunk.content)])) insertTerm.run(chunkId, term);
    for (const tag of chunk.tags) insertTag.run(chunkId, tag.type, tag.value);
  });
  return id;
}

/** Rebuild deterministic COA chunks after a table-template upgrade. */
export function rebuildCoaKnowledgeChunks(db: Db): number {
  const documents = db.prepare(`SELECT scope, title, content FROM knowledge_documents
    WHERE lower(title) LIKE '%coa%' OR lower(content) LIKE '%certificate of analysis%'`).all() as Array<{
      scope: KnowledgeScope;
      title: string;
      content: string;
    }>;
  for (const document of documents) {
    importKnowledgeDocument(db, document);
  }
  return documents.length;
}

/** Add report identity tags to documents imported before report tagging existed. */
export function backfillKnowledgeDocumentTags(db: Db): number {
  const documents = db.prepare("SELECT id, title, content FROM knowledge_documents").all() as Array<{ id: number; title: string; content: string }>;
  const clear = db.prepare("DELETE FROM knowledge_chunk_tags WHERE chunk_id IN (SELECT id FROM knowledge_chunks WHERE document_id = ?)");
  const chunks = db.prepare("SELECT id, content FROM knowledge_chunks WHERE document_id = ? ORDER BY chunk_index");
  const insert = db.prepare("INSERT OR IGNORE INTO knowledge_chunk_tags (chunk_id, tag_type, tag_value) VALUES (?, ?, ?)");
  db.transaction(() => {
    for (const document of documents) {
      clear.run(document.id);
      const documentTags = extractDocumentTags(document.title, document.content);
      const productTags = documentTags.filter((tag) => tag.type === "product");
      const hasSingleProduct = productTags.length === 1;
      for (const chunk of chunks.all(document.id) as Array<{ id: number; content: string }>) {
        const tagsForChunk = documentTags.filter((tag) => tag.type !== "product" || hasSingleProduct || normalizeText(chunk.content).includes(normalizeText(tag.value)));
        for (const tag of mergeTags(tagsForChunk, extractTags(chunk.content))) insert.run(chunk.id, tag.type, tag.value);
      }
    }
  })();
  return documents.length;
}

export function deleteKnowledgeDocument(db: Db, documentId: number, semanticIndex?: SemanticIndex): void {
  semanticIndex?.removeByDocument(documentId);
  db.prepare("DELETE FROM knowledge_documents WHERE id = ?").run(documentId);
}

/** Generate vectors after import. A failed embedding call leaves lexical search usable. */
export async function indexKnowledgeDocument(
  db: Db,
  documentId: number,
  provider: EmbeddingProvider,
  index: SemanticIndex,
): Promise<void> {
  const chunks = db.prepare("SELECT id, content FROM knowledge_chunks WHERE document_id = ? ORDER BY chunk_index").all(documentId) as Array<{ id: number; content: string }>;
  const embeddings = await provider.embed(chunks.map((chunk) => chunk.content));
  if (embeddings.length !== chunks.length) throw new Error("Embedding count does not match knowledge chunks");
  db.transaction(() => {
    index.removeByDocument(documentId);
    for (let position = 0; position < chunks.length; position++) {
      const chunk = chunks[position]!;
      const embedding = embeddings[position]!;
      index.upsert(chunk.id, embedding);
    }
  })();
}

/** Rebuild active vectors after enabling a new embedding model or restoring a backup. */
export async function indexActiveKnowledgeDocuments(
  db: Db,
  provider: EmbeddingProvider,
  index: SemanticIndex,
): Promise<void> {
  const documents = db.prepare("SELECT id FROM knowledge_documents WHERE status = 'active' ORDER BY id").all() as Array<{ id: number }>;
  for (const document of documents) {
    try {
      await indexKnowledgeDocument(db, document.id, provider, index);
    } catch {
      enqueueDocumentIndex(db, document.id);
    }
  }
}

/** ── Background index retry queue ──────────────────────────────────────── */

const RETRY_BASE_MS = 30_000;
const RETRY_CAP_MS = 4 * 3_600_000;

/** Insert or reset a queue entry so the background scheduler will retry it. */
export function enqueueDocumentIndex(db: Db, documentId: number, error?: string): void {
  const now = Date.now();
  db.prepare(`INSERT INTO knowledge_index_queue (document_id, retry_count, max_retries, last_error, next_retry_at, status, created_at, updated_at)
    VALUES (?, 0, 10, ?, ?, 'pending', ?, ?)
    ON CONFLICT(document_id) DO UPDATE SET
      retry_count = 0,
      last_error = excluded.last_error,
      next_retry_at = excluded.next_retry_at,
      status = 'pending',
      updated_at = excluded.updated_at`)
    .run(documentId, error ?? null, now, now, now);
}

export interface IndexQueueEntry {
  documentId: number;
  title: string;
  retryCount: number;
  maxRetries: number;
  lastError: string | null;
  status: string;
}

/** List all pending/failed queue entries (for admin display). */
export function listIndexQueue(db: Db): Map<number, IndexQueueEntry> {
  const rows = db.prepare(`SELECT q.document_id AS documentId, COALESCE(d.title, '(已删除)') AS title,
    q.retry_count AS retryCount, q.max_retries AS maxRetries, q.last_error AS lastError, q.status
    FROM knowledge_index_queue q LEFT JOIN knowledge_documents d ON d.id = q.document_id
    WHERE q.status IN ('pending', 'failed')
    ORDER BY q.next_retry_at`).all() as IndexQueueEntry[];
  return new Map(rows.map((r) => [r.documentId, r]));
}

/** Mark a document's vector index as done (e.g. after a manual re-index trigger). */
export function clearIndexQueueEntry(db: Db, documentId: number): void {
  db.prepare("DELETE FROM knowledge_index_queue WHERE document_id = ?").run(documentId);
}

/**
 * Process all queue entries whose scheduled time has arrived. Returns counts
 * so the scheduler can log them. Errors in individual documents are caught and
 * the queue entry is updated with exponential backoff.
 */
export async function processIndexQueue(
  db: Db,
  provider: EmbeddingProvider,
  index: SemanticIndex,
): Promise<{ processed: number; succeeded: number; failed: number }> {
  const now = Date.now();
  const entries = db.prepare(
    `SELECT document_id, retry_count, max_retries
     FROM knowledge_index_queue
     WHERE status = 'pending' AND next_retry_at <= ?
     ORDER BY next_retry_at LIMIT 20`,
  ).all(now) as Array<{ document_id: number; retry_count: number; max_retries: number }>;

  let succeeded = 0;
  let failed = 0;

  for (const entry of entries) {
    const ts = Date.now();
    db.prepare("UPDATE knowledge_index_queue SET status = 'indexing', updated_at = ? WHERE document_id = ?").run(ts, entry.document_id);
    try {
      await indexKnowledgeDocument(db, entry.document_id, provider, index);
      db.prepare("UPDATE knowledge_index_queue SET status = 'done', updated_at = ? WHERE document_id = ?").run(Date.now(), entry.document_id);
      succeeded++;
    } catch (error) {
      const retryCount = entry.retry_count + 1;
      const maxRetries = entry.max_retries;
      const nextRetry = retryCount >= maxRetries ? 0 : Date.now() + Math.min(RETRY_BASE_MS * Math.pow(2, retryCount), RETRY_CAP_MS);
      const newStatus = retryCount >= maxRetries ? "failed" : "pending";
      const errorMsg = error instanceof Error ? error.message : String(error);
      db.prepare(
        `UPDATE knowledge_index_queue SET retry_count = ?, last_error = ?, next_retry_at = ?, status = ?, updated_at = ? WHERE document_id = ?`,
      ).run(retryCount, errorMsg, nextRetry, newStatus, Date.now(), entry.document_id);
      failed++;
    }
  }

  return { processed: entries.length, succeeded, failed };
}

/**
 * Launch a background polling loop. Returns a dispose function.
 * In-flight API calls are allowed to finish before the next tick.
 */
export function startIndexScheduler(
  db: Db,
  provider: EmbeddingProvider,
  index: SemanticIndex,
  pollIntervalMs = 30_000,
  log?: (msg: string) => void,
): () => void {
  let running = true;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function tick() {
    if (!running) return;
    try {
      const result = await processIndexQueue(db, provider, index);
      if (result.processed > 0 && log) {
        log(`index queue: ${result.succeeded} ok, ${result.failed} failed`);
      }
    } catch {
      // scheduler errors are non-fatal
    }
    if (running) {
      timer = setTimeout(tick, pollIntervalMs);
    }
  }

  timer = setTimeout(tick, pollIntervalMs);

  return () => {
    running = false;
    if (timer) clearTimeout(timer);
  };
}

export function listKnowledgeDocuments(db: Db, scope: KnowledgeScope): KnowledgeDocument[] {
  return db.prepare("SELECT id, scope, title, content, status, updated_at AS updatedAt FROM knowledge_documents WHERE scope = ? ORDER BY updated_at DESC, id DESC").all(scope) as KnowledgeDocument[];
}

export function setKnowledgeDocumentStatus(db: Db, id: number, status: "active" | "disabled"): void {
  db.prepare("UPDATE knowledge_documents SET status = ?, updated_at = ? WHERE id = ?").run(status, Date.now(), id);
}

/** Inverted-index recall + semantic recall -> hybrid ranking -> document dedupe. */
export function retrieveKnowledge(
  db: Db,
  searchTerms: readonly string[],
  scopes: KnowledgeScope[],
  semanticIndex?: SemanticIndex,
  queryEmbeddings?: readonly number[] | readonly (readonly number[])[],
): KnowledgeSearchResult {
  const terms = expandKnowledgeSearchTerms(searchTerms);
  if (!terms.length || !scopes.length) return { status: "empty", hits: [] };
  const queryTokens = [...new Set(terms.flatMap(tokenizeForSearch))];
  if (!queryTokens.length) return { status: "empty", hits: [] };
  const scopeMarks = scopes.map(() => "?").join(",");
  const reportValues = [...new Set(terms.flatMap((term) => [...term.matchAll(/\b[A-Z]{2,10}-\d{6,}(?:-\d{1,4})?\b/gu)].map((match) => match[0]!.toUpperCase())))];
  const knownProductTags = db.prepare("SELECT DISTINCT tag_value AS value FROM knowledge_chunk_tags WHERE tag_type = 'product'").all() as Array<{ value: string }>;
  const productValues = knownProductTags
    .filter((tag) => tag.value.length >= 3 && terms.some((term) => normalizeText(term).includes(normalizeText(tag.value))))
    .map((tag) => tag.value);
  const identityValues = reportValues.length > 0 ? reportValues : [...new Set(productValues)];
  const restrictedDocumentIds = identityValues.length === 0 ? [] : (db.prepare(`SELECT DISTINCT c.document_id AS documentId
    FROM knowledge_chunk_tags t JOIN knowledge_chunks c ON c.id = t.chunk_id
    JOIN knowledge_documents d ON d.id = c.document_id
    WHERE d.status = 'active' AND d.scope IN (${scopeMarks})
      AND t.tag_type IN ('report', 'batch', 'product') AND t.tag_value IN (${identityValues.map(() => "?").join(",")})`)
    .all(...scopes, ...identityValues) as Array<{ documentId: number }>).map((row) => row.documentId);
  const restrictedProductChunkIds = productValues.length === 0 ? [] : (db.prepare(`SELECT DISTINCT t.chunk_id AS chunkId
    FROM knowledge_chunk_tags t JOIN knowledge_chunks c ON c.id = t.chunk_id
    JOIN knowledge_documents d ON d.id = c.document_id
    WHERE d.status = 'active' AND d.scope IN (${scopeMarks})
      AND t.tag_type = 'product' AND t.tag_value IN (${productValues.map(() => "?").join(",")})`)
    .all(...scopes, ...productValues) as Array<{ chunkId: number }>).map((row) => row.chunkId);
  // A report or batch identifier is unique enough to narrow the answer. A
  // product tag is not: imported documents can lack aliases or a tag, so it
  // stays a preferred recall path while the full-corpus path remains open.
  const restrictToReport = reportValues.length > 0 && restrictedDocumentIds.length > 0;
  const restrictToProductChunks = false;
  const termMarks = queryTokens.map(() => "?").join(",");
  const coarse = db.prepare(`SELECT c.id AS chunkId, c.document_id AS documentId, COUNT(*) AS matched
    FROM knowledge_chunk_terms t JOIN knowledge_chunks c ON c.id = t.chunk_id
    JOIN knowledge_documents d ON d.id = c.document_id
    WHERE d.status = 'active' AND d.scope IN (${scopeMarks}) AND t.term IN (${termMarks})
    GROUP BY c.id ORDER BY matched DESC, c.id DESC LIMIT ?`).all(...scopes, ...queryTokens, COARSE_LIMIT)
    .filter((row: { documentId: number; chunkId: number }) => (!restrictToReport || restrictedDocumentIds.includes(Number(row.documentId)))
      && (!restrictToProductChunks || restrictedProductChunkIds.includes(Number((row as { chunkId: number }).chunkId)))) as Array<{ chunkId: number; documentId: number; matched: number }>;
  const normalizedTerms = terms.map(normalizeText).filter(Boolean);
  const titleDocuments = db.prepare(`SELECT id, title FROM knowledge_documents
    WHERE status = 'active' AND scope IN (${scopeMarks})`).all(...scopes) as Array<{ id: number; title: string }>;
  const titleDocumentIds = titleDocuments
    .filter((document) => (!restrictToReport || restrictedDocumentIds.includes(document.id)) && !restrictToProductChunks && normalizedTerms.some((term) => normalizeText(document.title).includes(term)))
    .map((document) => document.id);
  const titleCandidates = titleDocumentIds.flatMap((documentId) => {
    const chunk = db.prepare("SELECT id AS chunkId FROM knowledge_chunks WHERE document_id = ? ORDER BY chunk_index LIMIT 1")
      .get(documentId) as { chunkId: number } | undefined;
    return chunk ? [chunk] : [];
  });
  const reportCandidates = (!restrictToProductChunks ? restrictedDocumentIds : []).flatMap((documentId) => {
    const chunk = db.prepare("SELECT id AS chunkId FROM knowledge_chunks WHERE document_id = ? ORDER BY chunk_index LIMIT 1")
      .get(documentId) as { chunkId: number } | undefined;
    return chunk ? [chunk] : [];
  });
  const productCandidates = restrictedProductChunkIds.map((chunkId) => ({ chunkId }));
  const semanticByChunk = new Map<number, number>();
  if (semanticIndex) {
    for (const embedding of normalizeQueryEmbeddings(queryEmbeddings)) {
      for (const hit of semanticIndex.search(embedding, scopes, COARSE_LIMIT)) {
        const previous = semanticByChunk.get(hit.chunkId);
        if (previous === undefined || hit.distance < previous) semanticByChunk.set(hit.chunkId, hit.distance);
      }
    }
  }
  const semantic = [...semanticByChunk.entries()]
    .map(([chunkId, distance]) => ({ chunkId, distance }))
    .filter((row) => !restrictToProductChunks || restrictedProductChunkIds.includes(row.chunkId))
    .sort((a, b) => a.distance - b.distance || a.chunkId - b.chunkId);
  if (!coarse.length && !titleCandidates.length && !reportCandidates.length && !productCandidates.length && !semantic.length) return { status: "empty", hits: [] };
  const coarseIds = [...new Set([
    ...coarse.map((row) => row.chunkId),
    ...titleCandidates.map((row) => row.chunkId),
    ...reportCandidates.map((row) => row.chunkId),
    ...productCandidates.map((row) => row.chunkId),
    ...semantic.map((row) => row.chunkId),
  ])];
  const idMarks = coarseIds.map(() => "?").join(",");
  const rows = (db.prepare(`SELECT c.id AS chunkId, d.id AS documentId, d.title, c.content
    FROM knowledge_chunks c JOIN knowledge_documents d ON d.id = c.document_id WHERE c.id IN (${idMarks})`).all(...coarseIds) as ChunkRow[])
    .filter((row) => (!restrictToReport || restrictedDocumentIds.includes(row.documentId))
      && (!restrictToProductChunks || restrictedProductChunkIds.includes(row.chunkId)));
  const rrf = new Map<number, number>();
  rankRrf(rrf, coarse.map((row) => row.chunkId));
  rankRrf(rrf, titleCandidates.map((row) => row.chunkId));
  rankRrf(rrf, reportCandidates.map((row) => row.chunkId));
  rankRrf(rrf, productCandidates.map((row) => row.chunkId));
  rankRrf(rrf, semantic.map((row) => row.chunkId));
  const titleRank = [...rows].filter((row) => normalizedTerms.some((term) => normalizeText(row.title).includes(term))).sort((a, b) => a.title.length - b.title.length).map((row) => row.chunkId);
  rankRrf(rrf, titleRank);
  const exactRank = rows.filter((row) => normalizedTerms.some((term) => normalizeText(row.content).includes(term))).map((row) => row.chunkId);
  rankRrf(rrf, exactRank);
  const frequencies = db.prepare(`SELECT term, COUNT(*) AS count FROM knowledge_chunk_terms WHERE term IN (${termMarks}) GROUP BY term`).all(...queryTokens) as Array<{ term: string; count: number }>;
  const total = Number((db.prepare("SELECT COUNT(*) AS count FROM knowledge_chunks").get() as { count: number }).count);
  const idf = new Map(frequencies.map(({ term, count }) => [term, Math.log((total + 1) / (count + 0.5))]));
  const fallback = Math.log((total + 1) / 0.5);
  const queryVectors = terms.map((term) => vector(term, idf, fallback));
  const tagValues = [...new Set(terms.flatMap((term) => [...term.matchAll(/\b[A-Za-z][A-Za-z0-9_-]{1,63}\b/gu)].map((match) => match[0]!.toUpperCase())))];
  const tagRank = tagValues.length === 0 ? [] : db.prepare(`SELECT t.chunk_id AS chunkId
    FROM knowledge_chunk_tags t WHERE t.tag_value IN (${tagValues.map(() => "?").join(",")})
    AND t.chunk_id IN (${idMarks})`).all(...tagValues, ...coarseIds) as Array<{ chunkId: number }>;
  rankRrf(rrf, tagRank.map((row) => row.chunkId));
  const ranked = rows.map((row) => {
    const body = vector(row.content, idf, fallback);
    const title = vector(row.title, idf, fallback);
    const fine = Math.max(...queryVectors.map((query) => cosine(query, body) * 0.82 + cosine(query, title) * 0.18));
    const semanticScore = semanticByChunk.has(row.chunkId)
      ? semanticSimilarity(semanticByChunk.get(row.chunkId)!) * SEMANTIC_SCORE_WEIGHT
      : 0;
    return { ...row, score: fine + semanticScore + (rrf.get(row.chunkId) ?? 0) * 3 };
  }).sort((a, b) => b.score - a.score || a.chunkId - b.chunkId);
  const hits: KnowledgeHit[] = [];
  const usedDocuments = new Set<number>();
  for (const row of ranked) {
    if (usedDocuments.has(row.documentId)) continue;
    usedDocuments.add(row.documentId);
    hits.push(row);
    if (hits.length === RESULT_LIMIT) break;
  }
  if (!hits.length) return { status: "empty", hits: [] };
  const first = hits[0]!;
  if (first.score < MIN_CONFIDENCE) return { status: "low_confidence", hits, reason: "资料匹配度不足" };
  return { status: "ok", hits };
}
