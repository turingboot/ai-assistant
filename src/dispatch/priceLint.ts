import type { QuoteTier } from "../domain/quote.js";

/** Outbound money must come from a successful tool in this customer turn. */
export interface AuthorizedPrice {
  currency: string;
  minor: number;
  kind?: "unit" | "total" | "shipping";
  productCode?: string;
  quantity?: number;
  tier?: QuoteTier;
}

export type LintResult = { ok: true } | { ok: false; suspicious: string[] };

export interface PriceLintOptions {
  /** Only for diagnostics. Customer replies require the exact tool-provided total. */
  allowCalculatedTotals?: boolean;
}

const ALIASES: Record<string, string> = {
  "$": "USD", "US$": "USD", 美元: "USD", 美金: "USD",
  "¥": "CNY", RMB: "CNY", 人民币: "CNY", 元: "CNY", 块: "CNY",
  "€": "EUR", 欧元: "EUR", "£": "GBP", 英镑: "GBP",
};

function currencyCode(marker: string): string {
  const key = marker.normalize("NFKC").trim().toUpperCase();
  return ALIASES[key] ?? key;
}

// Require a currency marker so that dimensions, dates and SKU numbers are not
// treated as prices. Capture the full decimal, even when its precision is invalid.
const currency = String.raw`(?:US\$|USD|CNY|RMB|EUR|GBP|CAD|AUD|HKD|SGD|JPY|INR|人民币|美元|美金|欧元|英镑)`;
const amount = String.raw`(?:[+-]+\s*)?\.?\d+(?:,+\d+)*(?:\.+\d+)*(?:e[+-]?\d+)?`;
// A marker followed by another number belongs to the next amount.
const suffixEnd = String.raw`(?![a-z]|[ \t]*\d)`;
// Do not consume the end of a SKU as a suffix price in "RT20 USD 999".
const pricePattern = new RegExp(
  String.raw`((?<![a-z])${currency}|[$¥€£])(?:\s*:)?\s*\*{0,2}(${amount})(?:\s*(${currency}|元|块)${suffixEnd})?`
  + String.raw`|(?<![a-z\d_.+-])(${amount})\*{0,2}\s*(元|块|(?:${currency}|[$¥€£])${suffixEnd})`,
  "giu",
);

/** Compare exact integer minor units. Reject ambiguous grouping or precision. */
function toMinor(raw: string): number {
  if (!/^\+?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/u.test(raw)) return NaN;
  const [whole, fraction = ""] = raw.replaceAll(",", "").split(".");
  const minor = Number(whole + fraction.padEnd(2, "0"));
  return Number.isSafeInteger(minor) ? minor : NaN;
}

function normalizePrices(text: string): string {
  // A Chinese comma separates clauses. NFKC alone turns it into a grouping comma.
  return text.replaceAll("，", ", ").replaceAll("−", "-").normalize("NFKC");
}

function* amountsIn(text: string) {
  for (const match of text.matchAll(pricePattern)) {
    const raw = match[2] ?? match[4]!;
    const currency = currencyCode(match[1] ?? match[5]!);
    const conflicting = match[3] && currencyCode(match[3]) !== currency;
    const negative = match[1] && text[match.index - 1] === "-";
    yield { raw, currency, minor: conflicting || negative ? NaN : toMinor(raw), index: match.index, end: match.index + match[0].length };
  }
}

/** Extract only explicitly denominated thresholds from approved shipping policies. */
export function extractQuotedAmounts(outputs: readonly string[]): AuthorizedPrice[] {
  const prices: AuthorizedPrice[] = [];
  for (const output of outputs) {
    for (const { currency, minor } of amountsIn(normalizePrices(output))) {
      if (Number.isFinite(minor)) prices.push({ currency, minor });
    }
  }
  return prices;
}

function priceKind(before: string, after: string): AuthorizedPrice["kind"] {
  if (/(?:\bunit\s+price|单价)\s*(?:is|是|为)?\s*[:=]?\s*$/iu.test(before)) return "unit";
  if (/(?:\btotal|总价|总额|合计|总共|一共|共计|应付)\s*(?:is|是|为)?\s*[:=]?\s*$/iu.test(before)) return "total";
  if (/^\s*(?:each\b|per\s+unit\b|\/件|\/个)/iu.test(after)) return "unit";
  return undefined;
}

function isShippingClause(before: string, after: string): boolean {
  const boundary = /[.,;!?。]/u;
  const clause = `${before.split(boundary).at(-1)} ${after.split(boundary)[0]}`;
  return /包邮|免邮|邮费|运费|发货|配送|快递|\b(?:ship(?:s|ped|ping)?|delivery|freight|postage|env[ií]os?|entregas?|portes?)\b/iu.test(clause);
}

/**
 * Tool metadata carries the SKU, quantity and unit/total role. Narrow by
 * unambiguous labels on the same line, leaving ordinary prose alone.
 * Bare amounts are accepted only by legacy diagnostic callers.
 */
export function lintOutboundPrices(
  text: string,
  allowedAmounts: readonly (AuthorizedPrice | string)[],
  options: PriceLintOptions = {},
): LintResult {
  const allowed = allowedAmounts.map((price): AuthorizedPrice => typeof price === "string"
    ? { currency: "", minor: toMinor(price) }
    : { ...price, currency: currencyCode(price.currency) });
  const suspicious: string[] = [];
  for (const line of normalizePrices(text).split("\n")) {
    const quantities = [...line.matchAll(/\b(\d+(?:,\d{3})*)\+?\s*(?:units?\b|kits?\b|pcs\b|件|个|盒|套)/giu)];
    const quantity = quantities.length === 1 ? Number(quantities[0]![1]!.replaceAll(",", "")) : undefined;
    const codes = new Set(allowed.flatMap(({ productCode }) =>
      productCode && line.toUpperCase().includes(productCode.toUpperCase()) ? [productCode] : []));
    for (const { raw, currency, minor, index, end } of amountsIn(line)) {
      const before = line.slice(Math.max(0, index - 64), index);
      const after = line.slice(end, end + 64);
      const kind = priceKind(before, after);
      const valid = Number.isFinite(minor) && allowed.some((price) => {
        if (price.currency && price.currency !== currency) return false;
        if (kind && price.kind && kind !== price.kind) return false;
        if (price.kind === "shipping" && !isShippingClause(before, after)) return false;
        if (quantity !== undefined) {
          if (price.quantity !== undefined && price.quantity !== quantity) return false;
          if (price.tier && (quantity < price.tier.minQty || quantity > (price.tier.maxQty ?? Infinity))) return false;
        }
        if (codes.size === 1 && price.productCode && !codes.has(price.productCode)) return false;
        if (price.minor === minor) return true;
        return options.allowCalculatedTotals && (kind === "total" || /=\s*$/u.test(before))
          && price.minor > 0 && minor > price.minor && minor % price.minor === 0;
      });
      if (!valid) suspicious.push(raw);
    }
  }
  return suspicious.length > 0 ? { ok: false, suspicious } : { ok: true };
}
