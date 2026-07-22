/**
 * 确定性报价引擎(SPEC FR1 / FR2)。
 *
 * 这是系统里唯一产生价格数字的地方。LLM 只能转述本函数的输出——
 * 它没有任何工具可以自行定价,规则覆盖不到时只能如实说无法报价。
 *
 * 约定:
 *  - 档位为闭区间 minQty ≤ qty ≤ maxQty;maxQty = null 表示开顶档。
 *  - 金额一律整数「分」(minor units),避免浮点误差影响 AC2 的精确匹配。
 */

export interface PriceRule {
  /** 档位下界(含),正整数 */
  minQty: number;
  /** 档位上界(含);null = 开顶 */
  maxQty: number | null;
  /** 单价,整数分 */
  unitPriceMinor: number;
  currency: string;
  /** 起订量;null = 无限制 */
  moq: number | null;
}

export interface QuoteTier {
  minQty: number;
  maxQty: number | null;
}

export type QuoteResult =
  | {
      status: "ok";
      qty: number;
      unitPriceMinor: number;
      totalMinor: number;
      currency: string;
      tier: QuoteTier;
      moq: number | null;
    }
  /** 数量低于起订量 */
  | { status: "below_moq"; qty: number; moq: number }
  /** 规则未覆盖该数量(空隙、超出上界、无规则)——必须如实告知,禁止猜价 */
  | { status: "no_rule"; qty: number }
  /** 数量本身不合法 */
  | { status: "invalid_qty"; qty: number };

function isPositiveInt(n: number): boolean {
  return Number.isInteger(n) && n > 0;
}

export function computeQuote(rules: readonly PriceRule[], qty: number): QuoteResult {
  if (!isPositiveInt(qty)) {
    return { status: "invalid_qty", qty };
  }

  // 起订量取所有规则中的最小值:任一档位允许即可下单
  const moqs = rules.map((r) => r.moq).filter((m): m is number => m !== null);
  const effectiveMoq = moqs.length > 0 ? Math.min(...moqs) : null;
  if (effectiveMoq !== null && qty < effectiveMoq) {
    return { status: "below_moq", qty, moq: effectiveMoq };
  }

  const hit = rules.find(
    (rule) => qty >= rule.minQty && (rule.maxQty === null || qty <= rule.maxQty),
  );
  if (!hit) {
    return { status: "no_rule", qty };
  }

  return {
    status: "ok",
    qty,
    unitPriceMinor: hit.unitPriceMinor,
    totalMinor: hit.unitPriceMinor * qty,
    currency: hit.currency,
    tier: { minQty: hit.minQty, maxQty: hit.maxQty },
    moq: hit.moq,
  };
}

/**
 * 写入/导入价格规则前的校验。返回人类可读的错误列表(空数组 = 通过)。
 * 重叠必须拒绝:否则同一数量会有两个价格,报价失去确定性。
 */
export function validatePriceRules(rules: readonly PriceRule[]): string[] {
  const errors: string[] = [];

  rules.forEach((rule, index) => {
    const label = `第 ${index + 1} 条规则`;
    if (!isPositiveInt(rule.minQty)) {
      errors.push(`${label}:数量下界必须是正整数(当前 ${rule.minQty})`);
    }
    if (rule.maxQty !== null) {
      if (!isPositiveInt(rule.maxQty)) {
        errors.push(`${label}:数量上界必须是正整数或留空表示不封顶(当前 ${rule.maxQty})`);
      } else if (rule.maxQty < rule.minQty) {
        errors.push(`${label}:数量上界 ${rule.maxQty} 小于下界 ${rule.minQty}`);
      }
    }
    if (!Number.isInteger(rule.unitPriceMinor) || rule.unitPriceMinor < 0) {
      errors.push(`${label}:单价必须是非负整数(以分为单位,当前 ${rule.unitPriceMinor})`);
    }
    if (rule.moq !== null && !isPositiveInt(rule.moq)) {
      errors.push(`${label}:起订量必须是正整数或留空(当前 ${rule.moq})`);
    }
  });

  const currencies = new Set(rules.map((r) => r.currency));
  if (currencies.size > 1) {
    errors.push(`同一产品的价格规则币种不一致(${[...currencies].join(" / ")}),V1.0 每个产品只支持单一币种`);
  }

  // 两两比对区间是否重叠(规则条数很少,O(n²) 足够且更易读)
  for (let i = 0; i < rules.length; i++) {
    for (let j = i + 1; j < rules.length; j++) {
      const a = rules[i]!;
      const b = rules[j]!;
      const aMax = a.maxQty ?? Number.POSITIVE_INFINITY;
      const bMax = b.maxQty ?? Number.POSITIVE_INFINITY;
      if (a.minQty <= bMax && b.minQty <= aMax) {
        const fmt = (r: PriceRule) => `${r.minQty}–${r.maxQty ?? "不封顶"}`;
        errors.push(`第 ${i + 1} 条与第 ${j + 1} 条数量区间重叠(${fmt(a)} 与 ${fmt(b)})`);
      }
    }
  }

  return errors;
}

/** 分 → 展示用金额字符串,例如 1200 → "12.00" */
export function formatMinor(minor: number): string {
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(minor);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}
