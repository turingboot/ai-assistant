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

/**
 * 标签类型取值由 `attribute_defs` 中 roles 含 'tag' 的维度决定,所以是开放的
 * 字符串。内置抽取器仍产出 sku/model/report/batch/product/cas —— 对不卖医药的
 * 商家它们只是不命中,不需要为此改代码。
 */
type KnowledgeTagType = string;

/** 商家自配的标签维度:key 是标签类型,pattern 是抽取正则 */
export interface TagDimension {
  key: string;
  pattern: string | null;
}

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
function buildScannedChunks(title: string, content: string, extraDimensions: TagDimension[] = []): KnowledgeChunk[] {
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

  const documentTags = extractDocumentTags(title, content, extraDimensions);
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

/**
 * @param extraDimensions 商家自配的标签维度(roles 含 'tag' 且有 pattern)。
 *   内置抽取器覆盖不到的品类词汇 —— 服装的季节、五金的材质 —— 从这里进来,
 *   是**追加**而不是替换,所以医药商家的行为完全不变。
 */
export function extractDocumentTags(
  title: string,
  content: string,
  extraDimensions: readonly TagDimension[] = [],
): KnowledgeTag[] {
  const tags = new Map<string, KnowledgeTag>();
  const add = (type: KnowledgeTagType, value: string | undefined) => {
    const normalized = value?.trim().toUpperCase();
    if (normalized) tags.set(`${type}:${normalized}`, { type, value: normalized });
  };
  const source = `${title}\n${content}`;

  for (const dimension of extraDimensions) {
    if (!dimension.pattern) continue;
    let matcher: RegExp;
    try {
      // 配置来自后台,坏正则只跳过该维度 —— 导入不该因为一条配置整批失败
      matcher = new RegExp(dimension.pattern, "giu");
    } catch {
      continue;
    }
    // 有捕获组取第一组,否则取整个匹配
    for (const match of source.matchAll(matcher)) add(dimension.key, match[1] ?? match[0]);
  }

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
function buildCoaChunks(title: string, content: string, extraDimensions: TagDimension[] = []): KnowledgeChunk[] {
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
  const documentTags = extractDocumentTags(title, content, extraDimensions);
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

export function buildChunks(
  title: string,
  content: string,
  extraDimensions: TagDimension[] = [],
): KnowledgeChunk[] {
  if (/certificate\s+of\s+analysis|\bcoa\b/iu.test(`${title}\n${content}`)) return buildCoaChunks(title, content, extraDimensions);
  if (/--\s*\d+\s+(?:of|\/)\s*\d+\s*--/iu.test(content)) return buildScannedChunks(title, content, extraDimensions);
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
  const documentTags = extractDocumentTags(title, content, extraDimensions);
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

export function expandKnowledgeSearchTerms(searchTerms: readonly string[]): string[] {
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

const RETRY_BASE_MS = 30_000;
const RETRY_CAP_MS = 4 * 3_600_000;

export interface IndexQueueEntry {
  documentId: number;
  title: string;
  retryCount: number;
  maxRetries: number;
  lastError: string | null;
  status: string;
}


