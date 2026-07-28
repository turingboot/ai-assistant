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

/** "1,350.00" → 1350;便于与工具给的金额做数值比较 */
function toNumber(raw: string): number {
  return Number(raw.replace(/,/g, ""));
}

/**
 * @param text 准备发给客户的回复
 * @param allowedAmounts 本轮 get_quote 返回过的金额字符串(单价与总价)
 */
export function lintOutboundPrices(text: string, allowedAmounts: readonly string[]): LintResult {
  if (!text.trim()) return { ok: true };

  const allowed = new Set(allowedAmounts.map(toNumber).filter((n) => Number.isFinite(n)));
  const suspicious: string[] = [];

  for (const match of text.matchAll(PRICE_PATTERN)) {
    const raw = match[1] ?? match[2];
    if (raw === undefined) continue;
    const value = toNumber(raw);
    if (!Number.isFinite(value)) continue;
    if (!allowed.has(value)) suspicious.push(raw);
  }

  return suspicious.length > 0 ? { ok: false, suspicious } : { ok: true };
}

/**
 * Pull authorized amounts from get_quote tool text.
 * Labels may be Chinese (单价/总价) or English (Unit price/Total); values may include a currency suffix.
 */
export function extractQuotedAmounts(toolOutputs: readonly string[]): string[] {
  const amounts: string[] = [];
  const pattern =
    /(?:单价|总价|Unit\s*price|Total)[:：]\s*(\d[\d,]*(?:\.\d{1,2})?)/gi;
  for (const output of toolOutputs) {
    for (const match of output.matchAll(pattern)) {
      const raw = match[1];
      if (raw !== undefined) amounts.push(raw);
    }
  }
  return amounts;
}
