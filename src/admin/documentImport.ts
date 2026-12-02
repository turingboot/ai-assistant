import mammoth from "mammoth";
import WordExtractor from "word-extractor";
import { PDFParse } from "pdf-parse";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ImportRow } from "./import.js";
import type { ExtractedPrice } from "../domain/priceReview.js";
import type { ExtractedDocumentLink } from "../domain/documentLinks.js";
import { extractSupplierCoaMarkdown } from "./coaTemplateParser.js";
import { resolveProjectPath, resolvePythonExecutable } from "./pythonRuntime.js";

function stringValue(value: unknown): string {
  return value === undefined || value === null ? "" : String(value).trim();
}

function moneyToMinor(value: string): number | undefined {
  const parsed = Number(value.replace(/[,$¥￥\s]/gu, ""));
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 100) : undefined;
}

function currency(value: string): string {
  const upper = value.toUpperCase();
  if (upper.includes("USD") || value.includes("$")) return "USD";
  if (upper.includes("EUR") || value.includes("€")) return "EUR";
  return "CNY";
}

/** Extract only rows that are explicit enough to become a review candidate. */
export function extractPricesFromRows(rows: ImportRow[]): ExtractedPrice[] {
  const prices: ExtractedPrice[] = [];
  for (const { raw } of rows) {
    const productCode = stringValue(raw.code);
    const minQty = Number(stringValue(raw.minQty));
    const maxRaw = stringValue(raw.maxQty);
    const maxQty = maxRaw ? Number(maxRaw) : null;
    const unitPriceMinor = moneyToMinor(stringValue(raw.unitPrice));
    const moqRaw = stringValue(raw.moq);
    const moq = moqRaw ? Number(moqRaw) : null;
    if (!productCode || !Number.isInteger(minQty) || minQty <= 0 || unitPriceMinor === undefined || (maxQty !== null && (!Number.isInteger(maxQty) || maxQty <= 0)) || (moq !== null && (!Number.isInteger(moq) || moq <= 0))) continue;
    const productName = stringValue(raw.name);
    prices.push({ productCode, ...(productName ? { productName } : {}), minQty, maxQty, unitPriceMinor, currency: stringValue(raw.currency) || "CNY", moq });
  }
  return prices;
}

/** Extract prices from a free-form price table. Returns candidates for review. */
export function extractPricesFromText(text: string): ExtractedPrice[] {
  const prices: ExtractedPrice[] = [];
  const lines = text.split(/\r?\n/);
  let activeSku: string | undefined;
  let activeProductName: string | undefined;
  let skuLine = -100;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    // Skip Janoshik multi-tier rows — they'll be handled by the multi-tier pass below
    if (/janoshik/i.test(line)) continue;

    // 1) Detect a SKU or model identifier (with or without prefix label).
    const skuMatch = line.match(
      /(?:SKU|产品编码|货号|型号)\s*[:：#]?\s*([A-Za-z0-9][A-Za-z0-9_-]{1,63})/iu,
    );
    // Also accept a standalone product code pattern: 2+ uppercase letters + hyphen + digits.
    const codeMatch = !skuMatch
      ? line.match(/\b([A-Z]{2,}-\d{2,})\b/)
      : null;
    const catalogSkuMatch = line.match(/^([A-Z][A-Z0-9-]{1,31}\d+)\b/u);
    if (skuMatch?.[1]) {
      activeSku = skuMatch[1];
      activeProductName = undefined;
      skuLine = i;
    } else if (catalogSkuMatch?.[1]) {
      // A supplier catalog row often starts with a short code such as RT5,
      // followed by the specification and a single USD price.
      const nextSku = catalogSkuMatch[1];
      const priorFamily = activeSku?.match(/^[A-Z]+/u)?.[0];
      const nextFamily = nextSku.match(/^[A-Z]+/u)?.[0];
      if (priorFamily && nextFamily && priorFamily !== nextFamily) activeProductName = undefined;
      activeSku = nextSku;
      skuLine = i;
      const inlineName = line.match(/^[A-Z0-9][A-Z0-9-]{1,31}\d+\s+([A-Za-z][A-Za-z() +\-/]{2,60}?)\s+\d+(?:\.\d+)?\s*(?:mg|iu)\b/u)?.[1];
      if (inlineName) activeProductName = inlineName.replace(/\s+/gu, " ").trim();
    } else if (codeMatch?.[1]) {
      // Only adopt standalone codes when the line looks like a product context
      // (short, not a full sentence, no price on same line).
      const hasPriceOnLine = /[¥￥$€]?\s*[\d,]+(?:\.\d+)?\s*(?:CNY|USD|EUR|RMB|元|美元|欧元)/iu.test(line);
      if (!hasPriceOnLine && line.length < 80) {
        activeSku = codeMatch[1];
        activeProductName = undefined;
        skuLine = i;
      }
    }

    // Catalog PDFs commonly put the product name on its own line after the
    // first SKU. Keep it only as display context; the SKU remains the key.
    if (activeSku && i - skuLine <= 3 && /^[A-Za-z][A-Za-z() +\-/]{2,80}$/u.test(line) && !/\d+(?:\.\d+)?\s*(?:mg|iu)\b/iu.test(line)) {
      activeProductName = line.replace(/\s+/gu, " ").trim();
    }

    // A packaged catalog specification is not a quantity tier. Parse it
    // before generic tier matching so "10 vials $54" cannot become qty=10.
    // Skip multi-tier lines (3 trailing numbers) — handled by multi-tier pass below.
    const catalogPrice = line.match(/\b((\d+(?:\.\d+)?)\s*(?:mg|iu)\s*\*?\s*\d+\s*vials?)\b\s*\$?\s*(\d+(?:\.\d+)?)/iu);
    if (catalogPrice?.[3] && activeSku && i - skuLine <= 3) {
      // Skip multi-tier lines (3+ prices) — handled by multi-tier pass below
      const trailing = line.split(/\t|\s{2,}|\s*\|\s*/).map((p) => Number(p.replace(/[$,]/gu, ""))).filter((n) => Number.isFinite(n) && n > 0 && n < 100000);
      if (trailing.length < 3) {
        const unitPriceMinor = moneyToMinor(catalogPrice[3]);
        if (unitPriceMinor !== undefined) {
          prices.push({
            productCode: activeSku,
            ...(activeProductName ? { productName: activeProductName } : {}),
            specification: catalogPrice[1]!.replace(/\s+/g, " ").trim(),
            minQty: 1,
            maxQty: null,
            unitPriceMinor,
            currency: "USD",
            moq: null,
          });
        }
        continue;
      }
    }

    // 2) Detect price tier line: "1-99 件: 12 USD", "100+ 件 10 USD", "1-99: 8.50 CNY"
    // Requires a unit suffix, explicit colon, or currency symbol to avoid
    // matching the product code line itself (e.g. "WT-100").
    const tier = line.match(
      /(\d+)\s*(?:[-~至到]\s*(\d+)\s*)?(?:\+|以上)?\s*(?:件|个|pcs?)?(?:\+|以上)?\s*[:：]?\s*([¥￥$€]?[\d,.]+)\s*(CNY|USD|EUR|RMB)?/iu,
    );
    if (tier?.[3]) {
      const hasUnit = /(?:件|个|pcs?)/iu.test(tier[0]);
      const hasColon = /[:：]/.test(tier[0]);
      const hasSymbol = /[¥￥$€]/.test(tier[0]);
      if (hasUnit || hasColon || hasSymbol) {
        const priceText = tier[3];
        const unitPriceMinor = moneyToMinor(priceText);
        if (unitPriceMinor !== undefined && activeSku && i - skuLine <= 15) {
          prices.push({
            productCode: activeSku,
            minQty: Number(tier[1]),
            maxQty: tier[2] ? Number(tier[2]) : null,
            unitPriceMinor,
            currency: currency(`${priceText} ${tier[4] ?? ""}`),
            moq: null,
          });
        }
        continue; // matched a valid tier; skip single/inline
      }
      // Guard failed — likely the tier regex backtracked over a false
      // positive. Fall through to single/inline checks.
    }

    // 3) Detect single unit price: "价格：12.00元/个" or "售价 12 USD each"
    const single = line.match(
      /(?:价格|售价|单价|price|unit\s*price)\s*[:：为]?\s*[¥￥$€]?\s*([\d,.]+)\s*(?:元|美元|欧元|港币|CNY|USD|EUR|HKD)?/iu,
    );
    if (single?.[1]) {
      const unitPriceMinor = moneyToMinor(single[1]);
      if (unitPriceMinor !== undefined && activeSku && i - skuLine <= 15) {
        prices.push({
          productCode: activeSku,
          minQty: 1,
          maxQty: null,
          unitPriceMinor,
          currency: currency(line),
          moq: null,
        });
      }
      continue;
    }

    // 4) Inline: "1-99pcs 12USD 100-999pcs 10USD", "1000+pcs 8USD", "100+ 件 10 美元"
    const inlineAll = line.matchAll(
      /(\d+)\s*(?:[-~至到]\s*(\d+)\s*)?(?:\+|以上)?\s*(?:件|个|pcs?)(?:\+|以上)?\s*[:：]?\s*([¥￥$€]?[\d,.]+)\s*(CNY|USD|EUR|RMB)?/giu,
    );
    let found = false;
    for (const match of inlineAll) {
      const priceText = match[3];
      if (!priceText) continue;
      const unitPriceMinor = moneyToMinor(priceText);
      if (unitPriceMinor !== undefined && activeSku && i - skuLine <= 8) {
        prices.push({
          productCode: activeSku,
          minQty: Number(match[1]),
          maxQty: match[2] ? Number(match[2]) : null,
          unitPriceMinor,
          currency: currency(`${priceText} ${match[4] ?? ""}`),
          moq: null,
        });
        found = true;
      }
    }
    if (found) continue;
  }

  // Single-price catalog rows - staged as 1+ candidates for human review.
  const catalogRows = text.matchAll(/\b([A-Z]{2,}[A-Z0-9-]*\d+)\s+([A-Za-z][A-Za-z() +\-/]{2,60}?)\s+(\d+(?:\.\d+)?mg\s*\*\s*\d+\s*vials?)\s+\$\s*(\d+(?:\.\d+)?)/giu);
  for (const match of catalogRows) {
    const unitPriceMinor = moneyToMinor(match[4] ?? "");
    if (unitPriceMinor === undefined) continue;
    const candidate: ExtractedPrice = {
      productCode: match[1]!,
      productName: match[2]!.replace(/\s+/gu, " ").trim(),
      minQty: 1,
      maxQty: null,
      unitPriceMinor,
      currency: "USD",
      moq: null,
    };
    if (!prices.some((price) => price.productCode === candidate.productCode && price.minQty === candidate.minQty && price.maxQty === candidate.maxQty && price.unitPriceMinor === candidate.unitPriceMinor && price.currency === candidate.currency)) {
      prices.push(candidate);
    }
  }

  // Multi-tier: 3-line groups + compact lines. Tracks family name per code-prefix.
  const seenCodes = new Set(prices.map((p) => p.productCode));
  const familyNames = new Map<string, string>(); // prefix → name
  // Phase 1: 3-line groups (CODE / name / data-with-prices)
  for (let i = 0; i < lines.length - 2; i++) {
    const codeLine = lines[i]!.trim();
    const nameLine = lines[i + 1]!.trim();
    const dataLine = lines[i + 2]!.trim();
    const cm = codeLine.match(/^([A-Z][A-Z0-9-]{1,31}\d+)$/u);
    if (!cm || seenCodes.has(cm[1]!)) continue;
    if (nameLine.length > 80 || /^https?:\/\//i.test(nameLine) || /janoshik/i.test(nameLine)) continue;
    // Name line must NOT contain 3 trailing prices (that means it's a data line, not a name)
    const nameTrailing = nameLine.split(/\t|\s{2,}|\s*\|\s*/).map((p) => Number(p.replace(/[$,]/gu, ""))).filter((n) => Number.isFinite(n) && n > 0 && n < 100000);
    if (nameTrailing.length >= 3) continue;
    const dParts = dataLine.split(/\t|\s{2,}|\s*\|\s*/).map((p) => p.trim()).filter(Boolean);
    const dn = dParts.slice(-3).map((p) => Number(p.replace(/[$,]/gu, "")));
    if (dn.length < 3 || dn.some((n) => !Number.isFinite(n) || n <= 0 || n >= 100000)) continue;
    if (!dParts.some((p) => /^\d+(?:\.\d+)?\s*(?:mg|iu)\b/i.test(p))) continue;
    const sku = cm[1]!; const bp = moneyToMinor(String(dn[0]!)); if (bp === undefined) continue;
    const p20 = moneyToMinor(String(dn[1]!)); const p50 = moneyToMinor(String(dn[2]!));
    const prefix = sku.match(/^[A-Z]+/u)?.[0] ?? "";
    if (!/^[A-Z][A-Z0-9-]{1,31}\d+\s/u.test(nameLine)) familyNames.set(prefix, nameLine);
    const name = familyNames.get(prefix) ?? nameLine;
    const spec = dParts.find((p) => /^\d+(?:\.\d+)?\s*(?:mg|iu)\b/i.test(p)) || undefined;
    const sf: { specification: string } | {} = spec ? { specification: spec } : {};
    seenCodes.add(sku);
    prices.push({ productCode: sku, productName: name, ...sf, minQty: 1, maxQty: 19, unitPriceMinor: bp, currency: "USD", moq: null });
    prices.push({ productCode: sku, productName: name, ...sf, minQty: 20, maxQty: 49, unitPriceMinor: p20!, currency: "USD", moq: 20 });
    prices.push({ productCode: sku, productName: name, ...sf, minQty: 50, maxQty: null, unitPriceMinor: p50!, currency: "USD", moq: 50 });
  }
  // Phase 2: 2-line groups (CODE / spec + Janoshik? + 3 prices)
  for (let i = 0; i < lines.length - 1; i++) {
    const codeLine = lines[i]!.trim();
    const dataLine = lines[i + 1]!.trim();
    const cm = codeLine.match(/^([A-Z][A-Z0-9-]{1,31}\d+)$/u);
    if (!cm || seenCodes.has(cm[1]!)) continue;
    const dParts = dataLine.split(/\t|\s{2,}|\s*\|\s*/).map((p) => p.trim()).filter(Boolean);
    if (dParts.length < 4) continue;
    const dn = dParts.slice(-3).map((p) => Number(p.replace(/[$,]/gu, "")));
    if (dn.length < 3 || dn.some((n) => !Number.isFinite(n) || n <= 0 || n >= 100000)) continue;
    if (!dParts.some((p) => /^\d+(?:\.\d+)?\s*(?:mg|iu)\b/i.test(p))) continue;
    const sku = cm[1]!; const bp = moneyToMinor(String(dn[0]!)); if (bp === undefined) continue;
    const p20 = moneyToMinor(String(dn[1]!)); const p50 = moneyToMinor(String(dn[2]!));
    const prefix = sku.match(/^[A-Z]+/u)?.[0] ?? "";
    const spec = dParts.find((p) => /^\d+(?:\.\d+)?\s*(?:mg|iu)\b/i.test(p)) || undefined;
    const name = familyNames.get(prefix) ?? sku;
    seenCodes.add(sku);
    const sf: { specification: string } | {} = spec ? { specification: spec } : {};
    prices.push({ productCode: sku, productName: name, ...sf, minQty: 1, maxQty: 19, unitPriceMinor: bp, currency: "USD", moq: null });
    prices.push({ productCode: sku, productName: name, ...sf, minQty: 20, maxQty: 49, unitPriceMinor: p20!, currency: "USD", moq: 20 });
    prices.push({ productCode: sku, productName: name, ...sf, minQty: 50, maxQty: null, unitPriceMinor: p50!, currency: "USD", moq: 50 });
  }
  // Phase 3: compact lines (CODE + spec + Janoshik? + 3 prices on same line)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    const parts = line.split(/\t|\s{2,}|\s*\|\s*/).map((p) => p.trim()).filter(Boolean);
    if (parts.length < 4) continue;
    const cm = parts[0]!.match(/^([A-Z][A-Z0-9-]{1,31}\d+)$/u);
    if (!cm || seenCodes.has(cm[1]!)) continue;
    const sku = cm[1]!; const prefix = sku.match(/^[A-Z]+/u)?.[0] ?? "";
    const endNums = parts.slice(-3).map((p) => Number(p.replace(/[$,]/gu, "")));
    if (endNums.length < 3 || endNums.some((n) => !Number.isFinite(n) || n <= 0 || n >= 100000)) continue;
    const bp = moneyToMinor(String(endNums[0]!)); if (bp === undefined) continue;
    const p20 = moneyToMinor(String(endNums[1]!)); const p50 = moneyToMinor(String(endNums[2]!));
    const middle = parts.slice(1, -3).filter((p) => !/janoshik/i.test(p));
    const spec = middle.find((p) => /^\d+(?:\.\d+)?\s*(?:mg|iu)\b/i.test(p)) || undefined;
    const nameParts = spec ? middle.filter((p) => p !== spec) : middle;
    const name = nameParts.length > 0 ? nameParts.join(" ").replace(/\s+/g, " ").trim() : (familyNames.get(prefix) ?? sku);
    seenCodes.add(sku);
    const sf: { specification: string } | {} = spec ? { specification: spec } : {};
    prices.push({ productCode: sku, productName: name, ...sf, minQty: 1, maxQty: 19, unitPriceMinor: bp, currency: "USD", moq: null });
    prices.push({ productCode: sku, productName: name, ...sf, minQty: 20, maxQty: 49, unitPriceMinor: p20!, currency: "USD", moq: 20 });
    prices.push({ productCode: sku, productName: name, ...sf, minQty: 50, maxQty: null, unitPriceMinor: p50!, currency: "USD", moq: 50 });
  }

  return prices;
}

export function isExplicitPriceTable(text: string, prices = extractPricesFromText(text)): boolean {
  if (prices.length === 0) return false;
  const hasPriceHeader = /(?:price|unit\s*price|价格|单价|报价|USD|CNY|EUR)/iu.test(text);
  const hasProductKey = /(?:SKU|产品编码|货号|型号|product\s*(?:code|id))/iu.test(text);
  return hasPriceHeader && (hasProductKey || prices.length >= 2);
}

export async function extractDocumentText(buffer: Buffer, filename: string): Promise<string> {
  const extension = filename.split(".").pop()?.toLowerCase();
  if (extension === "doc" || extension === "docx") {
    let content: string;
    try {
      if (extension === "docx") content = (await mammoth.extractRawText({ buffer })).value;
      else {
        // Pure JS OLE reader: the Windows installer does not need Office or LibreOffice.
        const document = await new WordExtractor().extract(buffer);
        content = [document.getBody(), document.getHeaders(), document.getFootnotes(), document.getEndnotes(), document.getTextboxes()].filter(Boolean).join("\n\n");
      }
    } catch {
      throw new Error("无法读取 Word 文件，请检查文件是否损坏或加密；可在 Word 中另存为未加密的 .docx 后上传");
    }
    if (!content.trim()) throw new Error("Word 文件没有可读取的文字；图片或扫描件请先转为文字文档后上传");
    return content.trim();
  }
  if (extension === "pdf") {
    const parser = new PDFParse({ data: buffer });
    try {
      return (await parser.getText()).text.trim();
    } finally {
      await parser.destroy();
    }
  }
  if (["txt", "md"].includes(extension ?? "")) return buffer.toString("utf8").trim();
  throw new Error("当前仅支持 PDF、Word、TXT、Markdown、CSV 和 Excel 文件");
}

export type KnowledgeSourceType = "native_pdf" | "ocr_pdf" | "baidu_ocr_pdf" | "doc" | "docx" | "text";

export interface KnowledgeTextExtraction {
  content: string;
  sourceType: KnowledgeSourceType;
}

interface OcrLine {
  text: string;
  confidence: number;
  bbox: number[];
}

interface OcrPage {
  pageNumber: number;
  text: string;
  lines: OcrLine[];
}

interface PositionedText { text: string; x: number; y: number; width?: number; pageNumber?: number; }
interface VisualRow { pageNumber: number; y: number; item: string; specification: string; result: string; line: string; }
interface CoaRow { item: string; specification: string; result: string; }

function oldJoinPdfTokens(items: readonly PositionedText[]): string {
  return [...items].sort((left, right) => left.x - right.x).map((item) => item.text).join(" ")
    .replace(/\s+([,.:;%°)])/gu, "$1").replace(/([(])\s+/gu, "$1").replace(/\s+-\s+/gu, "-").trim();
}

function cleanCoaText(value: string): string {
  return value
    .replace(/\s+/gu, " ")
    .replace(/\s+([,.:;%°)])/gu, "$1")
    .replace(/([(])\s+/gu, "$1")
    .replace(/(?<=[A-Za-z])\s*-\s*(?=[A-Za-z])/gu, "-")
    .replace(/(\d)\s*\.\s*(\d)/gu, "$1.$2")
    .replace(/\bN\s*M\s*T\b/giu, "NMT")
    .replace(/\bN\s*L\s*T\b/giu, "NLT")
    .replace(/Amino acid conte n t/giu, "Amino acid content")
    .replace(/Peptide c ontent/giu, "Peptide content")
    .replace(/Bacterial e ndotoxins/giu, "Bacterial endotoxins")
    .replace(/Microbial l imits/giu, "Microbial limits")
    .replace(/B atch/giu, "Batch")
    .replace(/\s+〜\s+/gu, "〜")
    .replace(/\s+～\s+/gu, "～")
    .trim();
}

function joinPdfTokens(items: readonly PositionedText[]): string {
  const sorted = [...items].sort((left, right) => left.x - right.x);
  let output = "";
  let previous: PositionedText | undefined;
  for (const item of sorted) {
    if (!output) {
      output = item.text;
    } else {
      const gap = item.x - ((previous?.x ?? 0) + (previous?.width ?? 0));
      const glue = gap < 1.5
        || /^[,.:;%°)]/u.test(item.text)
        || /[(\[]$/u.test(output)
        || /^[-~〜]/u.test(item.text)
        || /[-~〜]$/u.test(output)
        || (/^[a-z]$/iu.test(item.text) && gap < 6)
        || (/^\d$/u.test(item.text) && gap < 6);
      output += glue ? item.text : ` ${item.text}`;
    }
    previous = item;
  }
  return cleanCoaText(output);
}

function oldCoaChild(specification: string): { name: string; specification: string } {
  const colon = /^([^:]+):\s*(.+)$/u.exec(specification);
  if (colon) return { name: colon[1]!.trim(), specification: colon[2]!.trim() };
  const limit = /^(.*?)(?:\s+(?:NMT|NLT|≤|≥)\s*.+)$/iu.exec(specification);
  if (limit) return { name: limit[1]!.trim(), specification };
  return { name: specification, specification };
}

function coaChild(specification: string): { name: string; specification: string } {
  const colon = /^([^:]+):\s*(.+)$/u.exec(specification);
  if (colon) return { name: colon[1]!.trim(), specification: colon[2]!.trim() };
  const limit = /^(.*?)(?:\s+(?:NMT|NLT|[≤＜<]\s*.+))$/iu.exec(specification);
  if (limit) return { name: limit[1]!.trim(), specification };
  return { name: specification, specification };
}

function inferredCoaParent(specification: string): string | undefined {
  if (/^(?:Tyr|Aib|Glu|Gly|Thr|Phe|Ser|Asp|Ile|Leu|Lys|Ala|Val|Pro|α?MeLeu|AEEA)\s*:/iu.test(specification)) return "Amino acid content";
  if (/^(?:Methylene chloride|Acetonitrile|Methyl tert-butyl ether|DMF)\b/iu.test(specification)) return "Residual solvent";
  if (/^(?:TAMC|TYMC|E\.Coli|Total aerobic bacteria|Mould & Yeast|Bile tolerant enterobacteria|Pseudomonas aeruginosa|Staphylococcus aureus)\b/iu.test(specification)) return "Microbial Limits";
  if (/^(?:Trifluoroacetate ion|Acetate ion)\b/iu.test(specification)) return "Acid group ions";
  if (/^(?:Largest peak Detected|Total Peaks Detected|Any individual impurity|Total impurities)\b/iu.test(specification)) return "Related substances(HPLC)";
  return undefined;
}

/** Parse the supplier's stable three-column COA table from native PDF coordinates. */
async function extractTemplateCoaMarkdown(buffer: Buffer): Promise<string | undefined> {
  const document = await pdfjs.getDocument({ data: new Uint8Array(buffer), useWorkerFetch: false, isEvalSupported: false }).promise;
  const pages: PositionedText[][] = [];
  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
    const page = await document.getPage(pageNumber); const text = await page.getTextContent();
    pages.push(text.items.filter((item): item is typeof item & { str: string; transform: number[] } => "str" in item && "transform" in item && typeof item.str === "string")
      .filter((item) => item.str.trim()).map((item) => ({ text: item.str.trim(), x: item.transform[4] ?? 0, y: item.transform[5] ?? 0 })));
  }
  const allText = pages.flat().map((item) => item.text).join(" ");
  if (!/Certificate of Analysis/iu.test(allText) || !/ITEMS/iu.test(allText) || !/SPECIFICATIONS/iu.test(allText) || !/RESULTS/iu.test(allText)) return undefined;
  const grouped = pages.map((items) => {
    const rows: PositionedText[][] = [];
    for (const item of [...items].sort((a, b) => b.y - a.y || a.x - b.x)) {
      const row = rows.find((candidate) => Math.abs(candidate[0]!.y - item.y) <= 6);
      if (row) row.push(item); else rows.push([item]);
    }
    return rows;
  });
  const headerRows = grouped[0] ?? [];
  const valueFor = (label: string, left: boolean): string => {
    const target = label.replace(/\s+/gu, "");
    const row = headerRows.find((candidate) => joinPdfTokens(candidate).replace(/\s+/gu, "").includes(target));
    if (!row) return "N/A";
    return joinPdfTokens(row.filter((item) => left ? item.x > 180 && item.x < 320 : item.x > 430));
  };
  const product = valueFor("Product", true); const productNo = valueFor("Product No.", true);
  const batch = valueFor("Batch No.", true); const mfg = valueFor("Mfg. Date", true);
  const cas = valueFor("CAS No.", false); const formula = valueFor("Molecular Formula", false);
  const quantity = valueFor("Quantity", false); const retest = valueFor("Retest Date", false);
  if ([product, batch, cas].some((value) => value === "N/A")) return undefined;
  const rows: CoaRow[] = []; let parent = ""; let tableStarted = false;
  for (const pageRows of grouped) for (const row of pageRows) {
    const line = joinPdfTokens(row);
    if (/ITEMS.*SPECIFICATIONS.*RESULTS/iu.test(line)) { tableStarted = true; continue; }
    if (!tableStarted || /Certificate of Analysis|Conclusion:/iu.test(line)) continue;
    const item = joinPdfTokens(row.filter((part) => part.x < 200));
    const specification = joinPdfTokens(row.filter((part) => part.x >= 200 && part.x < 430));
    const result = joinPdfTokens(row.filter((part) => part.x >= 430));
    if (!item && !specification && !result) continue;
    if (/^Storage$/iu.test(item)) {
      const storage = [specification, result].filter(Boolean).join(" ").trim();
      if (storage) rows.push({ item: "Storage", specification: storage, result: "N/A" });
      continue;
    }
    if (item && !specification && !result) { parent = item; continue; }
    const inferredParent = inferredCoaParent(specification);
    if (item && specification && result) {
      const parentItem = inferredParent && /(Amino acid content|Residual solvent|Microbial|Acid group ions|Related substances)/iu.test(item) ? item : undefined;
      if (parentItem) { const child = coaChild(specification); rows.push({ item: `${parentItem} - ${child.name}`, specification: child.specification, result }); parent = parentItem; continue; }
      rows.push({ item, specification, result }); parent = item; continue;
    }
    const activeParent = inferredParent ?? parent;
    if (activeParent && specification && result) {
      const child = coaChild(specification); rows.push({ item: `${activeParent} - ${child.name}`, specification: child.specification, result }); continue;
    }
  }
  if (rows.length < 8) return undefined;
  const conclusion = /Conclusion:\s*([^\n]+)/iu.exec(allText)?.[1]?.trim() ?? "N/A";
  const header = `### 【COA 表头与基本信息】\n- 产品名称 (Product)：${product}\n- 产品编号 (Product No.)：${productNo}\n- CAS No.：${cas}\n- 分子式 (Molecular Formula)：${formula}\n- 批次号 (Batch No.)：${batch}\n- 报告编号 (Report No.)：N/A\n- 生产数量 (Quantity)：${quantity}\n- 生产日期 (Mfg. Date)：${mfg}\n- 复测日期 (Retest Date)：${retest}\n- 检验结论 (Conclusion)：${conclusion}`;
  const index = `### 【COA 检测项目索引】\n- 产品名称 (Product)：${product}\n- 产品编号 (Product No.)：${productNo}\n- 批次号 (Batch No.)：${batch}\n- 【ITEMS COUNT】：${rows.length}\n- 【ITEMS INDEX】：${rows.map((row) => row.item).join(" | ")}`;
  const blocks = rows.map((row) => `### 【COA 检测数据块】\n- 【RETRIEVAL KEY】：${product} | ${productNo} | ${batch} | ${row.item}\n- 产品名称 (Product)：${product}\n- 产品编号 (Product No.)：${productNo}\n- CAS No.：${cas}\n- 批次号 (Batch No.)：${batch}\n- 【ITEMS】：${row.item}\n- 【SPECIFICATIONS】：${row.specification}\n- 【RESULTS】：${row.result}`);
  return [header, index, ...blocks].join("\n\n");
}

function runProcess(command: string, args: string[]): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolveOutput(stdout);
      else reject(new Error(stderr.trim() || stdout.trim() || `OCR worker exited with code ${code ?? "unknown"}`));
    });
  });
}

function ocrContent(pages: OcrPage[]): string {
  return pages.map((page) => [
    `-- ${page.pageNumber} of ${pages.length} --`,
    // OCR engines return detection order, which is unreliable for a table.
    // Rebuild visual rows from bounding boxes so deterministic COA/HPLC
    // parsers receive "item specification result" and peak rows.
    ...ocrRows(page.lines),
  ].join("\n")).join("\n\n").trim();
}

function ocrRows(lines: OcrLine[]): string[] {
  const positioned = lines.map((line) => ({
    ...line,
    x: line.bbox.length >= 2 ? line.bbox.filter((_, index) => index % 2 === 0).reduce((sum, value) => sum + value, 0) / (line.bbox.length / 2) : 0,
    y: line.bbox.length >= 2 ? line.bbox.filter((_, index) => index % 2 === 1).reduce((sum, value) => sum + value, 0) / (line.bbox.length / 2) : Number.POSITIVE_INFINITY,
  })).sort((left, right) => left.y - right.y || left.x - right.x);
  const rows: Array<Array<typeof positioned[number]>> = [];
  for (const line of positioned) {
    const row = rows.at(-1);
    const rowY = row?.reduce((sum, item) => sum + item.y, 0) ?? 0;
    const averageY = row ? rowY / row.length : Number.NaN;
    if (!row || !Number.isFinite(line.y) || Math.abs(line.y - averageY) > 14) rows.push([line]);
    else row.push(line);
  }
  return rows.map((row) => row.sort((left, right) => left.x - right.x).map((line) => line.text).join(" "));
}

async function extractScannedPdfText(buffer: Buffer, filename: string): Promise<string> {
  const tempDirectory = await mkdtemp(join(tmpdir(), "ai-assistant-ocr-"));
  const sourcePath = join(tempDirectory, filename.replace(/[^A-Za-z0-9._-]/gu, "_") || "document.pdf");
  const python = resolvePythonExecutable(process.env.KNOWLEDGE_OCR_PYTHON, "Knowledge OCR");
  const worker = resolveProjectPath("scripts", "knowledge_ocr.py");
  try {
    await writeFile(sourcePath, buffer);
    const output = await runProcess(python, [worker, sourcePath]);
    const parsed = JSON.parse(output) as { pages?: OcrPage[]; error?: string };
    if (parsed.error) throw new Error(parsed.error);
    const pages = parsed.pages ?? [];
    const content = ocrContent(pages);
    if (!content) throw new Error("OCR did not return readable text");
    return content;
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/**
 * Optional last-resort OCR adapter. Credentials remain configuration only;
 * normal imports never leave the host when the native/local adapters succeed.
 */
async function extractBaiduOcrText(buffer: Buffer): Promise<string> {
  const apiKey = process.env.BAIDU_OCR_API_KEY;
  const secretKey = process.env.BAIDU_OCR_SECRET_KEY;
  if (!apiKey || !secretKey) throw new Error("Baidu OCR fallback is not configured");
  const tokenUrl = new URL("https://aip.baidubce.com/oauth/2.0/token");
  tokenUrl.searchParams.set("grant_type", "client_credentials");
  tokenUrl.searchParams.set("client_id", apiKey);
  tokenUrl.searchParams.set("client_secret", secretKey);
  const tokenResponse = await fetch(tokenUrl, { signal: AbortSignal.timeout(Number(process.env.BAIDU_OCR_TIMEOUT_MS ?? 12_000)) });
  const tokenPayload = await tokenResponse.json() as { access_token?: unknown; error_description?: unknown };
  if (!tokenResponse.ok || typeof tokenPayload.access_token !== "string") {
    throw new Error(`Baidu OCR authentication failed: ${String(tokenPayload.error_description ?? tokenResponse.status)}`);
  }
  const body = new URLSearchParams({ pdf_file: buffer.toString("base64") });
  const response = await fetch(`https://aip.baidubce.com/rest/2.0/ocr/v1/accurate_basic?access_token=${encodeURIComponent(tokenPayload.access_token)}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(Number(process.env.BAIDU_OCR_TIMEOUT_MS ?? 12_000)),
  });
  const payload = await response.json() as { words_result?: Array<{ words?: unknown }>; error_msg?: unknown };
  const content = (payload.words_result ?? []).map((row) => typeof row.words === "string" ? row.words.trim() : "").filter(Boolean).join("\n");
  if (!response.ok || !content) throw new Error(`Baidu OCR failed: ${String(payload.error_msg ?? response.status)}`);
  return content;
}

/** Knowledge imports use OCR only when a PDF has no meaningful text layer. */
export async function extractKnowledgeDocumentText(buffer: Buffer, filename: string): Promise<KnowledgeTextExtraction> {
  const extension = filename.split(".").pop()?.toLowerCase();
  // Reject mislabeled uploads before PDF workers or optional OCR runtimes start.
  // Allow the leading bytes tolerated by PDF readers, but require a PDF header.
  if (extension === "pdf" && !buffer.subarray(0, 1024).includes(Buffer.from("%PDF-"))) {
    throw new Error("文件不是有效 PDF");
  }
  let native = "";
  try {
    native = await extractDocumentText(buffer, filename);
  } catch (error) {
    if (extension !== "pdf") throw error;
  }
  if (extension !== "pdf") {
    return { content: native, sourceType: extension === "doc" || extension === "docx" ? extension : "text" };
  }
  const templateCoa = await extractSupplierCoaMarkdown(buffer).catch(() => undefined);
  if (templateCoa) return { content: templateCoa, sourceType: "native_pdf" };
  const meaningfulCharacters = native.replace(/\s+/gu, "").length;
  if (meaningfulCharacters >= 120) return { content: native, sourceType: "native_pdf" };
  try {
    const content = await extractScannedPdfText(buffer, filename);
    return { content, sourceType: "ocr_pdf" };
  } catch (localError) {
    try {
      const content = await extractBaiduOcrText(buffer);
      return { content, sourceType: "baidu_ocr_pdf" };
    } catch (baiduError) {
      throw new Error(`No readable PDF text: local OCR failed (${localError instanceof Error ? localError.message : String(localError)}); Baidu fallback failed (${baiduError instanceof Error ? baiduError.message : String(baiduError)})`);
    }
  }
}

export async function extractPdfLinks(buffer: Buffer, filename: string): Promise<ExtractedDocumentLink[]> {
  if (filename.split(".").pop()?.toLowerCase() !== "pdf") return [];
  const document = await pdfjs.getDocument({ data: new Uint8Array(buffer), useWorkerFetch: false, isEvalSupported: false }).promise;
  const links: ExtractedDocumentLink[] = [];
  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
    const page = await document.getPage(pageNumber);
    const annotations = await page.getAnnotations();
    const text = await page.getTextContent();
    const pageLines = text.items
      .filter((item): item is typeof item & { str: string; transform: number[] } => "str" in item && "transform" in item && typeof item.str === "string")
      .map((item) => ({ text: item.str.trim(), x: item.transform[4] ?? 0, y: item.transform[5] ?? 0 }))
      .filter((item) => item.text);
    for (const annotation of annotations) {
      if (annotation.subtype !== "Link" || !annotation.url || !/^https?:\/\//iu.test(annotation.url)) continue;
      const rect = "rect" in annotation && Array.isArray(annotation.rect) ? annotation.rect : undefined;
      const centerY = rect ? (rect[1]! + rect[3]!) / 2 : undefined;
      const nearby = centerY === undefined ? pageLines : pageLines.filter((item) => Math.abs(item.y - centerY) < 18);
      const context = nearby.map((item) => item.text).join(" ");
      const productCode = /\b([A-Z]{1,}[A-Z0-9-]*\d+)\b/u.exec(context)?.[1];
      const specification = /(\d+(?:\.\d+)?\s*(?:mg|iu)\s*\*?\s*\d+\s*vials?)/iu.exec(context)?.[1];
      const label = nearby.map((item) => item.text).find((value) => /janoshik|report|test/iu.test(value));
      links.push({ pageNumber, url: annotation.url, ...(label ? { label } : {}), ...(productCode ? { productCode } : {}), ...(specification ? { specification } : {}) });
    }
  }
  return links;
}
