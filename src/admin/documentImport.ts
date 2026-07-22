import mammoth from "mammoth";
import { PDFParse } from "pdf-parse";
import type { ImportRow } from "./import.js";
import type { ExtractedPrice } from "../domain/priceReview.js";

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

/**
 * Conservative text extractor for a price sheet: a SKU/产品编码 line establishes
 * product context; following `1-99 件: 12 USD` lines become candidates.
 */
export function extractPricesFromText(text: string): ExtractedPrice[] {
  const prices: ExtractedPrice[] = [];
  let productCode: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const code = line.match(/(?:SKU|产品编码|货号|型号)\s*[:：#]?\s*([A-Za-z0-9][A-Za-z0-9_-]*)/iu);
    if (code?.[1]) productCode = code[1];
    if (!productCode) continue;
    const tier = line.match(/(\d+)\s*(?:[-~至到]\s*(\d+)\s*)?(?:件|个|pcs?)?(?:以上)?\s*[:：]\s*([¥￥$€]?[\d,.]+)\s*(CNY|USD|EUR|RMB)?/iu);
    if (!tier) continue;
    const priceText = tier[3];
    if (!priceText) continue;
    const unitPriceMinor = moneyToMinor(priceText);
    if (unitPriceMinor === undefined) continue;
    prices.push({
      productCode,
      minQty: Number(tier[1]),
      maxQty: tier[2] ? Number(tier[2]) : null,
      unitPriceMinor,
      currency: currency(`${priceText} ${tier[4] ?? ""}`),
      moq: null,
    });
  }
  return prices;
}

export async function extractDocumentText(buffer: Buffer, filename: string): Promise<string> {
  const extension = filename.split(".").pop()?.toLowerCase();
  if (extension === "docx") return (await mammoth.extractRawText({ buffer })).value.trim();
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
