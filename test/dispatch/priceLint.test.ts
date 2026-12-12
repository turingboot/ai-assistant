/**
 * T10:出站价格护栏(SPEC FR1.1 / AC3)。
 *
 * 第三道防线。前两道是结构性的(价格只从 get_quote 出、工具白名单),
 * 这一道是运行时的:如果模型不知怎么说出了一个本轮工具没给过的价格,
 * 拦下来记日志并标记转人工,而不是发给客户。
 *
 * 设计取舍:宁可漏报也不能误报。规格、数量、日期里都是数字,
 * 把它们当成价格会把正常回复全拦下来——那比偶尔漏一个假价格更糟。
 */
import { describe, expect, it } from "vitest";
import {
  extractQuotedAmounts,
  lintOutboundPrices,
  type AuthorizedPrice,
} from "../../src/dispatch/priceLint.js";

describe("lintOutboundPrices — 放行正常回复", () => {
  it("回复里的价格与工具给的一致 → 放行", () => {
    const result = lintOutboundPrices("100 个的话是 10.00 元一个,总共 1000.00 元。", ["10.00", "1000.00"]);
    expect(result.ok).toBe(true);
  });

  it("模型省略小数位(10.00 说成 10 元)→ 放行", () => {
    expect(lintOutboundPrices("单价 10 元", ["10.00"]).ok).toBe(true);
  });

  it("模型加了千位分隔符 → 放行", () => {
    expect(lintOutboundPrices("总价 1,350.00 元", ["1350.00"]).ok).toBe(true);
  });

  it("本轮没调用报价工具、回复里也没有价格 → 放行", () => {
    expect(lintOutboundPrices("您好,请问需要什么产品?", []).ok).toBe(true);
  });

  it("数量、规格、日期等非价格数字不误伤", () => {
    const text = "这款是 350ml 的,现货 48 小时内发出,起订量 10 件,7–10 个工作日。";
    expect(lintOutboundPrices(text, []).ok).toBe(true);
  });

  it("百分比不误伤", () => {
    expect(lintOutboundPrices("加急需要加收 20% 的费用。", []).ok).toBe(true);
  });

  it("产品编码里的数字不误伤", () => {
    expect(lintOutboundPrices("推荐 MUG-350 和 BTL-500 两款。", []).ok).toBe(true);
  });
});

describe("lintOutboundPrices — 拦截可疑价格", () => {
  it("说出工具没给过的带币种价格 → 拦截", () => {
    const result = lintOutboundPrices("给您按 6.00 元一个吧", ["10.00"]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.suspicious).toContain("6.00");
  });

  it("本轮完全没调报价工具却说出价格 → 拦截", () => {
    const result = lintOutboundPrices("这款 12.50 元一个", []);
    expect(result.ok).toBe(false);
  });

  it("多个可疑数字全部列出,便于排查", () => {
    const result = lintOutboundPrices("单价 6.00 元,总价 600.00 元", ["10.00"]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.suspicious).toEqual(expect.arrayContaining(["6.00", "600.00"]));
  });

  it("部分匹配时仍拦截(只要有一个对不上)", () => {
    const result = lintOutboundPrices("单价 10.00 元,总价 900.00 元", ["10.00", "1000.00"]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.suspicious).toContain("900.00");
  });
});

describe("lintOutboundPrices — 边界情况", () => {
  const quote = extractQuotedAmounts(["Unit price: 20.00 USD\nTotal: 1200.00 USD"]);

  it.each(["USD 999", "usd999.00", "20 EUR", "欧元 20", "£20", "RMB 20", "US$20.009", "$20 EUR", "单价999元1个"])(
    "拒绝错误金额或错误币种 %s",
    (reply) => expect(lintOutboundPrices(reply, quote).ok).toBe(false),
  );

  it.each(["USD 20", "$20.00", "20 美元", "US$ 1,200", "USD 1,200.00", "20 USD, total $1,200."])(
    "允许同币种的合法写法 %s",
    (reply) => expect(lintOutboundPrices(reply, quote).ok).toBe(true),
  );

  it.each(["RT20", "SKU-001", "MUG350"])("货号 %s 的数字不占用后面的币种前缀", (code) => {
    expect(lintOutboundPrices(`${code} USD 20 each`, quote).ok).toBe(true);
    expect(lintOutboundPrices(`${code} USD 999 each`, quote).ok).toBe(false);
  });

  it.each([
    "-$20", "−20 USD", "USD - 20", "USD --20", "20.00.20 USD", "$20..00", "USD: 999",
    "USD 1,20,0", "$20e3", "20e3 USD", "USD **999**", "*999* USD", "$20 USD 999",
  ])(
    "拒绝负数、格式错误或未授权的金额 %s",
    (reply) => expect(lintOutboundPrices(reply, quote).ok).toBe(false),
  );

  it("不同币种的金额不能串用，中文别名与 ISO 币种等价", () => {
    const allowed = extractQuotedAmounts(["人民币 15，20 美元，99 EUR"]);
    expect(lintOutboundPrices("¥15, $20, €99", allowed).ok).toBe(true);
    expect(lintOutboundPrices("¥20, $99, €15", allowed).ok).toBe(false);
  });

  it("空文本放行", () => {
    expect(lintOutboundPrices("", ["10.00"]).ok).toBe(true);
  });

  it("整数金额带币种也能识别", () => {
    expect(lintOutboundPrices("单价 10 元", ["10.00"]).ok).toBe(true);
    expect(lintOutboundPrices("单价 66 元", ["10.00"]).ok).toBe(false);
  });

  it("英文币种表述同样识别", () => {
    expect(lintOutboundPrices("The unit price is 10.00 CNY", ["10.00"]).ok).toBe(true);
    expect(lintOutboundPrices("The unit price is 6.00 CNY", ["10.00"]).ok).toBe(false);
  });
});

describe("报价数量和价格档位", () => {
  const unit = { kind: "unit", productCode: "CUP-1", currency: "USD" } as const;
  const prices: AuthorizedPrice[] = [
    { ...unit, minor: 2000, tier: { minQty: 1, maxQty: 9 } },
    { ...unit, minor: 1000, tier: { minQty: 10, maxQty: null } },
    { ...unit, minor: 2000, quantity: 2 },
    { ...unit, kind: "total", minor: 4000, quantity: 2 },
  ];

  it("同轮查过所有档位后，仍然不能按另一档的单价报价", () => {
    expect(lintOutboundPrices("CUP-1: 2 units at $10 each, total $40.", prices).ok).toBe(false);
    expect(lintOutboundPrices("CUP-1: 2 units at $20 each, total $40.", prices).ok).toBe(true);
    expect(lintOutboundPrices("9 件每件 $20", prices).ok).toBe(true);
    expect(lintOutboundPrices("10 件每件 $20", prices).ok).toBe(false);
    expect(lintOutboundPrices("10 件每件 $10", prices).ok).toBe(true);
  });

  it("千位分隔符不能截断采购数量", () => {
    const reply = "CUP-1: 1,500 units at $20 each";
    expect(lintOutboundPrices(reply, [{ ...unit, quantity: 1500, minor: 2000 }]).ok).toBe(true);
    expect(lintOutboundPrices(reply, [{ ...unit, quantity: 500, minor: 2000 }]).ok).toBe(false);
  });
});

/**
 * 提取器决定了「哪些金额允许出现在回复里」。它漏掉一种 get_quote 输出格式,
 * 后果不是放过假价格,而是把**真价格**整条拦掉、客户收不到消息——
 * 档位报价就踩过这个坑,所以三种输出形态都要盯住。
 */
describe("extractQuotedAmounts — 覆盖 get_quote 的每种输出形态", () => {
  it("按数量报价:单价与总价都放行", () => {
    const output = "Product code: 5AD\nQuantity: 20\nUnit price: 88.00 USD\nTotal: 1760.00 USD";
    const allowed = extractQuotedAmounts([output]);
    expect(lintOutboundPrices("20 kits at $88.00 each, total $1,760.00.", allowed).ok).toBe(true);
  });

  it("档位表(无单价/总价标签)同样放行", () => {
    const output = [
      "Product: AOD9604 (5AD)",
      "Specification: 5mg*10vials",
      "1–19 units: 90.00 USD",
      "20–49 units: 88.00 USD",
      "50+ units: 85.00 USD",
    ].join("\n");
    const allowed = extractQuotedAmounts([output]);
    expect(lintOutboundPrices("1–19 kits $90.00, 20–49 kits $88.00, 50+ $85.00.", allowed).ok).toBe(true);
  });

  it("已发布价目表($ 前缀)放行", () => {
    const output = "SKU:5AD\nProduct:AOD9604\nPrice/USD:$90.00\n20+ Kit:$88.00\n50+ Kit:$85.00";
    const allowed = extractQuotedAmounts([output]);
    expect(lintOutboundPrices("单价 $90.00,20 件起 $88.00。", allowed).ok).toBe(true);
  });

  it("工具输出里的数量/规格不会被当成可放行金额", () => {
    const allowed = extractQuotedAmounts(["Product code: 5AD\nQuantity: 20\nUnit price: 88.00 USD"]);
    expect(lintOutboundPrices("给您优惠到 20 元。", allowed).ok).toBe(false);
  });

  it("模型自己乘出来的总价仍然拦截", () => {
    const allowed = extractQuotedAmounts(["Product: AOD9604 (RC10)\n20–49 units: 170.00 USD"]);
    const result = lintOutboundPrices("170.00 美元 × 30 = 5,100.00 美元", allowed);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.suspicious).toContain("5,100.00");
  });
});

describe("calculated totals", () => {
  it("allows a labelled total that is a whole-number multiple of a verified unit price", () => {
    const allowed = extractQuotedAmounts(["Product: MUG\n1-99 units: 12.00 CNY"]);
    expect(lintOutboundPrices("5 units at 12.00 CNY each, total 60.00 CNY.", allowed, {
      allowCalculatedTotals: true,
    }).ok).toBe(true);
  });

  it("still blocks an invented unit price after a quote", () => {
    expect(lintOutboundPrices("Special unit price: 6.00 CNY each.", ["12.00"], {
      allowCalculatedTotals: true,
    }).ok).toBe(false);
  });
});

describe("shipping-policy amount authorization", () => {
  const shipping: AuthorizedPrice[] = [{ currency: "USD", minor: 2000, kind: "shipping" }];

  it.each(["SKU-001 is $20.", "售价为20美元，运费另算。", "Free shipping. CUP-1 costs $20."])(
    "配送金额不能用来报商品价 %s",
    (reply) => expect(lintOutboundPrices(reply, shipping).ok).toBe(false),
  );

  it.each(["满20美元包邮", "免邮门槛为 20 美元", "Free shipping on orders over $20.", "Orders above $20 ship free.", "Envío gratis para pedidos de más de 20 USD."])(
    "放行同一分句内明确的包邮门槛 %s",
    (reply) => expect(lintOutboundPrices(reply, shipping).ok).toBe(true),
  );

  it("allows only an amount explicitly carried by the matched shipping FAQ", () => {
    const allowed = extractQuotedAmounts(["Orders over $2,000 ship free or $3,000 for a second service."])
      .map((price) => ({ ...price, kind: "shipping" as const }));
    expect(lintOutboundPrices("单价 2000 美元", allowed).ok).toBe(false);
    expect(lintOutboundPrices("运费 2000 元", allowed).ok).toBe(false);
    expect(lintOutboundPrices("Orders over $2,000 ship free or $3,000 for a second service.", allowed).ok).toBe(true);
    expect(lintOutboundPrices("Orders over $1,000 ship free.", allowed).ok).toBe(false);
  });

  it("recognizes a Chinese amount written after the number", () => {
    const allowed = extractQuotedAmounts(["Orders over 2000 元 ship free."]);

    expect(lintOutboundPrices("满 2000 元包邮。", allowed).ok).toBe(true);
  });
});
