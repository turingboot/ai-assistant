/**
 * 出站价格护栏(SPEC FR1.1 / AC3)—— 第三道防线。
 *
 * 前两道是结构性的:价格只能从 get_quote 出;工具白名单锁死能力。
 * 这一道是运行时兜底:万一模型说出了本轮工具没给过的价格数字,
 * 拦下来记日志 + 标记转人工,而不是直接发给客户。
 *
 * 取舍:**宁可漏报,不可误报**。
 * 规格(350ml)、数量(100 件)、工期(7–10 个工作日)里都是数字,
 * 把它们当价格会把正常回复全部拦掉——那比偶尔漏一个假价格糟得多。
 * 所以只认「明确带币种标记」的数字:后面跟「元/块/CNY/USD/¥/$」等。
 */

/** 只匹配明确带币种标记的数字,避免误伤规格/数量/日期 */
const PRICE_PATTERN =
  /(\d[\d,]*(?:\.\d{1,2})?)\s*(?:元|块|人民币|CNY|RMB|USD|EUR|美元|欧元)|(?:[¥￥$€])\s*(\d[\d,]*(?:\.\d{1,2})?)/gi;

export type LintResult = { ok: true } | { ok: false; suspicious: string[] };

export interface PriceLintOptions {
  /** Allow a clearly labelled total derived from a verified unit price. */
  allowCalculatedTotals?: boolean;
}

/** "1,350.00" → 1350;便于与工具给的金额做数值比较 */
function toNumber(raw: string): number {
  return Number(raw.replace(/,/g, ""));
}

/**
 * @param text 准备发给客户的回复
 * @param allowedAmounts 本轮 get_quote 返回过的金额字符串(单价与总价)
 */
export function lintOutboundPrices(text: string, allowedAmounts: readonly string[], options: PriceLintOptions = {}): LintResult {
  if (!text.trim()) return { ok: true };

  const allowed = new Set(allowedAmounts.map(toNumber).filter((n) => Number.isFinite(n)));
  const suspicious: string[] = [];

  for (const match of text.matchAll(PRICE_PATTERN)) {
    const raw = match[1] ?? match[2];
    if (raw === undefined) continue;
    const value = toNumber(raw);
    if (!Number.isFinite(value)) continue;
    if (allowed.has(value)) continue;
    if (options.allowCalculatedTotals && isCalculatedTotal(text, match.index ?? 0, value, allowed)) continue;
    suspicious.push(raw);
  }

  return suspicious.length > 0 ? { ok: false, suspicious } : { ok: true };
}

function isCalculatedTotal(text: string, index: number, value: number, allowed: ReadonlySet<number>): boolean {
  const before = text.slice(Math.max(0, index - 32), index);
  const after = text.slice(index, index + 32);
  const labelledTotal = /(?:total|subtotal|grand\s+total|sum|总价|合计|总额|总共|共计|应付)/iu.test(`${before}${after}`);
  const equation = /[=＝]\s*$/u.test(before);
  if (!labelledTotal && !equation) return false;
  return [...allowed].some((unit) => unit > 0 && value > unit && Number.isInteger(value / unit));
}

/**
 * Pull authorized amounts from get_quote tool text.
 *
 * 用的是和出站扫描同一个「什么算价格」的定义(PRICE_PATTERN),两边不会漂:
 * 凡是 get_quote 输出里带币种标记的数字都放行——它们本来就出自规则引擎。
 * 这样单次报价(`Unit price: 88.00 USD`)、档位表(`20–49 units: 88.00 USD`)、
 * 已发布价目(`Price/USD:$88.00`)三种格式都覆盖得到;
 * 而 `Quantity: 20`、`20–49 units`、`5mg*10vials` 里的数字没有币种,不会被误放行。
 *
 * 额外保留标签式匹配(单价/总价/Unit price/Total),兜住将来出现的无币种格式。
 */
export function extractQuotedAmounts(toolOutputs: readonly string[]): string[] {
  const amounts: string[] = [];
  const labelled = /(?:单价|总价|Unit\s*price|Total)[:：]\s*(\d[\d,]*(?:\.\d{1,2})?)/gi;
  for (const output of toolOutputs) {
    for (const match of output.matchAll(PRICE_PATTERN)) {
      const raw = match[1] ?? match[2];
      if (raw !== undefined) amounts.push(raw);
    }
    for (const match of output.matchAll(labelled)) {
      const raw = match[1];
      if (raw !== undefined) amounts.push(raw);
    }
  }
  return amounts;
}

/** Amounts explicitly authorized by a matched, non-product shipping FAQ. */
export function extractAuthorizedShippingPolicyAmounts(toolOutputs: readonly string[]): string[] {
  return toolOutputs.flatMap((output) => {
    const match = /\[AUTHORIZED_SHIPPING_POLICY_AMOUNTS:\s*([^\]]+)\]/u.exec(output);
    return match ? match[1]!.split("|").map((amount) => amount.trim()).filter(Boolean) : [];
  });
}
