/**
 * T4:确定性报价引擎 —— AC2 / AC3 的证据文件。
 *
 * 报价数字**永远**由这个纯函数算出,LLM 只负责转述。
 * 档位语义(待甲方确认,见 docs/CLIENT-CONFIRM.md A1):
 *   闭区间 minQty ≤ qty ≤ maxQty;maxQty 为 null 表示开顶档。
 * 金额一律用整数「分」(minor units),杜绝浮点误差。
 */
import { describe, expect, it } from "vitest";
import { computeQuote, validatePriceRules, type PriceRule } from "../../src/domain/quote.js";

/** 标准三档规则:1–99 / 100–499 / 500+,起订量 10 */
const tieredRules: PriceRule[] = [
  { minQty: 1, maxQty: 99, unitPriceMinor: 1200, currency: "CNY", moq: 10 },
  { minQty: 100, maxQty: 499, unitPriceMinor: 1000, currency: "CNY", moq: 10 },
  { minQty: 500, maxQty: null, unitPriceMinor: 850, currency: "CNY", moq: 10 },
];

describe("computeQuote — 档位边界(AC2 核心)", () => {
  it("qty 落在首档中间 → 首档单价", () => {
    const r = computeQuote(tieredRules, 50);
    expect(r).toMatchObject({ status: "ok", unitPriceMinor: 1200, totalMinor: 60000 });
  });

  it("qty = 档位下界(含)→ 该档", () => {
    expect(computeQuote(tieredRules, 100)).toMatchObject({ status: "ok", unitPriceMinor: 1000 });
    expect(computeQuote(tieredRules, 500)).toMatchObject({ status: "ok", unitPriceMinor: 850 });
  });

  it("qty = 档位上界(含)→ 仍是该档,不跳档", () => {
    expect(computeQuote(tieredRules, 99)).toMatchObject({ status: "ok", unitPriceMinor: 1200 });
    expect(computeQuote(tieredRules, 499)).toMatchObject({ status: "ok", unitPriceMinor: 1000 });
  });

  it("qty = 上界 + 1 → 进入下一档", () => {
    expect(computeQuote(tieredRules, 100)).toMatchObject({ unitPriceMinor: 1000 });
    expect(computeQuote(tieredRules, 500)).toMatchObject({ unitPriceMinor: 850 });
  });

  it("开顶档:任意大数量都命中最高档", () => {
    expect(computeQuote(tieredRules, 1_000_000)).toMatchObject({ status: "ok", unitPriceMinor: 850 });
  });

  it("返回命中的档位区间,便于话术里说明「数量档位」(FR2.3)", () => {
    const r = computeQuote(tieredRules, 250);
    expect(r).toMatchObject({ status: "ok", tier: { minQty: 100, maxQty: 499 } });
  });
});

describe("computeQuote — 总价计算", () => {
  it("总价 = 单价 × 数量,整数分无浮点误差", () => {
    // 0.07 元 × 3 在浮点下是 0.21000000000000002,整数分不会
    const rules: PriceRule[] = [{ minQty: 1, maxQty: null, unitPriceMinor: 7, currency: "CNY", moq: null }];
    expect(computeQuote(rules, 3)).toMatchObject({ totalMinor: 21 });
  });

  it("大数量总价精确", () => {
    expect(computeQuote(tieredRules, 100_000)).toMatchObject({ totalMinor: 85_000_000 });
  });
});

describe("computeQuote — 拒绝报价的情形(AC3:禁止编造)", () => {
  it("无任何规则 → no_rule", () => {
    expect(computeQuote([], 10)).toMatchObject({ status: "no_rule" });
  });

  it("数量落在档位空隙 → no_rule,不猜价", () => {
    const gapped: PriceRule[] = [
      { minQty: 1, maxQty: 10, unitPriceMinor: 500, currency: "CNY", moq: null },
      { minQty: 50, maxQty: 100, unitPriceMinor: 400, currency: "CNY", moq: null },
    ];
    expect(computeQuote(gapped, 25)).toMatchObject({ status: "no_rule" });
  });

  it("数量超出所有档位上界 → no_rule(无开顶档时)", () => {
    const capped: PriceRule[] = [
      { minQty: 1, maxQty: 100, unitPriceMinor: 500, currency: "CNY", moq: null },
    ];
    expect(computeQuote(capped, 101)).toMatchObject({ status: "no_rule" });
  });

  it("低于起订量 → below_moq,并带上起订量供话术说明", () => {
    expect(computeQuote(tieredRules, 5)).toMatchObject({ status: "below_moq", moq: 10 });
  });

  it("起订量边界:qty = moq 可报价", () => {
    expect(computeQuote(tieredRules, 10)).toMatchObject({ status: "ok" });
  });

  it("后续批量档 MOQ 不会覆盖首档 1-19 的单件报价", () => {
    const pdfRules: PriceRule[] = [
      { minQty: 1, maxQty: 19, unitPriceMinor: 16000, currency: "USD", moq: null },
      { minQty: 20, maxQty: 49, unitPriceMinor: 15800, currency: "USD", moq: 20 },
      { minQty: 50, maxQty: null, unitPriceMinor: 15500, currency: "USD", moq: 50 },
    ];
    expect(computeQuote(pdfRules, 1)).toMatchObject({ status: "ok", unitPriceMinor: 16000 });
    expect(computeQuote(pdfRules, 19)).toMatchObject({ status: "ok", unitPriceMinor: 16000 });
    expect(computeQuote(pdfRules, 20)).toMatchObject({ status: "ok", unitPriceMinor: 15800 });
  });

  it("数量非正整数 → invalid_qty", () => {
    expect(computeQuote(tieredRules, 0)).toMatchObject({ status: "invalid_qty" });
    expect(computeQuote(tieredRules, -5)).toMatchObject({ status: "invalid_qty" });
    expect(computeQuote(tieredRules, 1.5)).toMatchObject({ status: "invalid_qty" });
    expect(computeQuote(tieredRules, Number.NaN)).toMatchObject({ status: "invalid_qty" });
  });
});

describe("computeQuote — 币种与起订量透传(FR2.3)", () => {
  it("命中档位的币种随结果返回", () => {
    const usd: PriceRule[] = [{ minQty: 1, maxQty: null, unitPriceMinor: 999, currency: "USD", moq: 24 }];
    expect(computeQuote(usd, 30)).toMatchObject({ status: "ok", currency: "USD", moq: 24 });
  });

  it("无起订量时 moq 为 null,不编造", () => {
    const noMoq: PriceRule[] = [{ minQty: 1, maxQty: null, unitPriceMinor: 100, currency: "CNY", moq: null }];
    expect(computeQuote(noMoq, 1)).toMatchObject({ status: "ok", moq: null });
  });
});

describe("computeQuote — 结果确定性", () => {
  it("同样输入永远同样输出(与规则数组顺序无关)", () => {
    const shuffled = [...tieredRules].reverse();
    for (const qty of [10, 99, 100, 499, 500, 12345]) {
      expect(computeQuote(shuffled, qty)).toEqual(computeQuote(tieredRules, qty));
    }
  });
});

describe("validatePriceRules — 写入/导入时的规则校验", () => {
  it("正常阶梯通过校验", () => {
    expect(validatePriceRules(tieredRules)).toEqual([]);
  });

  it("区间重叠被拒绝(否则报价有歧义)", () => {
    const overlapping: PriceRule[] = [
      { minQty: 1, maxQty: 100, unitPriceMinor: 500, currency: "CNY", moq: null },
      { minQty: 50, maxQty: 200, unitPriceMinor: 400, currency: "CNY", moq: null },
    ];
    const errors = validatePriceRules(overlapping);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/重叠/);
  });

  it("两个开顶档被拒绝", () => {
    const twoOpen: PriceRule[] = [
      { minQty: 1, maxQty: null, unitPriceMinor: 500, currency: "CNY", moq: null },
      { minQty: 100, maxQty: null, unitPriceMinor: 400, currency: "CNY", moq: null },
    ];
    expect(validatePriceRules(twoOpen).join()).toMatch(/重叠/);
  });

  it("上界小于下界被拒绝", () => {
    const inverted: PriceRule[] = [
      { minQty: 100, maxQty: 10, unitPriceMinor: 500, currency: "CNY", moq: null },
    ];
    expect(validatePriceRules(inverted).join()).toMatch(/上界/);
  });

  it("下界非正整数被拒绝", () => {
    const bad: PriceRule[] = [
      { minQty: 0, maxQty: 10, unitPriceMinor: 500, currency: "CNY", moq: null },
    ];
    expect(validatePriceRules(bad).join()).toMatch(/下界/);
  });

  it("单价为负或非整数被拒绝", () => {
    expect(
      validatePriceRules([{ minQty: 1, maxQty: null, unitPriceMinor: -1, currency: "CNY", moq: null }]).join(),
    ).toMatch(/单价/);
    expect(
      validatePriceRules([{ minQty: 1, maxQty: null, unitPriceMinor: 1.5, currency: "CNY", moq: null }]).join(),
    ).toMatch(/单价/);
  });

  it("同一产品多币种被拒绝(V1.0 不支持)", () => {
    const mixed: PriceRule[] = [
      { minQty: 1, maxQty: 99, unitPriceMinor: 500, currency: "CNY", moq: null },
      { minQty: 100, maxQty: null, unitPriceMinor: 400, currency: "USD", moq: null },
    ];
    expect(validatePriceRules(mixed).join()).toMatch(/币种/);
  });

  it("空规则集通过校验(产品可以暂无价格)", () => {
    expect(validatePriceRules([])).toEqual([]);
  });
});

describe("formatQuote — 给模型转述用的结构化结果", () => {
  it("ok 结果包含话术必需的全部字段(FR2.3)", () => {
    const r = computeQuote(tieredRules, 250);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r).toHaveProperty("unitPriceMinor");
    expect(r).toHaveProperty("totalMinor");
    expect(r).toHaveProperty("currency");
    expect(r).toHaveProperty("qty", 250);
    expect(r).toHaveProperty("tier");
    expect(r).toHaveProperty("moq");
  });
});
