/**
 * 轻量种子脚本:直接用 better-sqlite3 写入,绕开所有 AI 依赖。
 *   npx tsx scripts/seed-lite.ts [数据库路径]
 */
import Database from "better-sqlite3";

const dbPath = process.argv[2] ?? process.env.DB_PATH ?? "data/app.sqlite";
const db = new Database(dbPath);

db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

const now = Date.now();

// 产品和价格
const products = [
  {
    code: "MUG-350",
    name: "陶瓷马克杯",
    desc: "白色亚光釉,可定制 logo,适合企业礼品",
    spec: "350ml / 高 9.5cm / 单个净重 320g",
    imageUrl: "https://example.com/mug-350.jpg",
    prices: [
      { minQty: 1, maxQty: 99, unitPriceMinor: 1200, moq: 10 },
      { minQty: 100, maxQty: 499, unitPriceMinor: 1000, moq: 10 },
      { minQty: 500, maxQty: null, unitPriceMinor: 850, moq: 10 },
    ],
  },
  {
    code: "BTL-500",
    name: "不锈钢保温杯",
    desc: "304 不锈钢双层真空,24 小时保温",
    spec: "500ml / 高 21cm",
    imageUrl: "https://example.com/btl-500.jpg",
    prices: [
      { minQty: 1, maxQty: 49, unitPriceMinor: 3500, moq: 5 },
      { minQty: 50, maxQty: null, unitPriceMinor: 2980, moq: 5 },
    ],
  },
  {
    code: "GLS-280",
    name: "双层玻璃杯",
    desc: "高硼硅玻璃,耐热差 150℃",
    spec: "280ml",
    imageUrl: null,
    prices: [{ minQty: 20, maxQty: null, unitPriceMinor: 1800, moq: 20 }],
  },
];

const faqs: Array<[string, string]> = [
  ["支持定制 logo 吗", "支持,起订量 100 件,需提供矢量图文件(AI 或 PDF 格式)。"],
  ["发货时间是多久", "现货 48 小时内发出,定制款 7–10 个工作日。"],
  ["可以先寄样品吗", "可以,样品费 50 元,正式下单后从货款中抵扣。"],
  ["支持哪些付款方式", "支持银行转账、支付宝、PayPal。大额订单付款方式可议。"],
  ["能开发票吗", "可以开增值税普通发票和专用发票,下单时备注抬头与税号。"],
  ["运费怎么算", "满 2000 元包邮,未满按实际重量收取快递费。"],
  ["支持退换货吗", "非定制产品 7 天内无理由退换,定制款不支持退货。"],
  ["支不支持无理由退货", "非定制产品支持 7 天无理由退货,定制产品不支持。退回商品需保持原包装完好。"],
  ["最小起订量是多少", "现货 10 件起订,定制款 100 件起订。"],
  ["产品材质是什么", "陶瓷杯身为高白泥,釉面为食品级无铅釉;保温杯为 304 不锈钢。"],
  ["有质检报告吗", "有 SGS 和 FDA 食品接触材料检测报告,可提供电子版。"],
  ["怎么下单", "您可以通过微信、电话或邮件联系我们下单。确认款式、数量和交期后,我们会发正式报价单。"],
  ["可以混批吗", "可以混批,现货产品支持多款混批,总数量达到最低起订量即可。"],
  ["有没有现货", "马克杯和保温杯常规款有现货,定制款和特殊颜色需要排产。具体请咨询客服确认库存。"],
  ["包装是什么样的", "默认白盒包装,可升级彩盒或礼盒。大货用标准出口纸箱,内衬珍珠棉防震。"],
  ["产品保修多久", "保温杯真空层保修 1 年,陶瓷杯无保修。非人为质量问题收到货 3 天内可换货。"],
  ["可以加急发货吗", "可以,加急订单优先排产,需加收 20% 加急费,具体交期视排单情况而定。"],
  ["价格还能优惠吗", "大批量订单价格可谈,单款单次超过 1000 件可申请阶梯价优惠。"],
  ["有别的颜色或款式吗", "马克杯目前有白色、黑色、米色可选;保温杯有银色、黑色。新款持续开发中,可关注朋友圈更新。"],
  ["可以到工厂参观吗", "欢迎来访,工厂在广东潮州,请提前 1 天预约以便安排接待。"],
  ["怎么联系你们", "您可以通过微信客服、电话 400-xxx-xxxx 或官网在线客服联系我们,工作日 9:00–18:00 在线。"],
];

// 写入产品
for (const p of products) {
  const existing = db.prepare("SELECT id FROM products WHERE code = ?").get(p.code) as { id: number } | undefined;
  if (existing) {
    db.prepare("UPDATE products SET name = ?, description = ?, spec = ?, image_url = ?, updated_at = ? WHERE id = ?")
      .run(p.name, p.desc, p.spec, p.imageUrl, now, existing.id);
  } else {
    db.prepare("INSERT INTO products (code, name, description, spec, image_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(p.code, p.name, p.desc, p.spec, p.imageUrl, now, now);
  }
  console.log(p.code);
}

// 写入价格
for (const p of products) {
  const row = db.prepare("SELECT id FROM products WHERE code = ?").get(p.code) as { id: number } | undefined;
  if (!row) continue;
  for (const pr of p.prices) {
    db.prepare(
      "INSERT OR REPLACE INTO price_rules (product_id, min_qty, max_qty, unit_price_minor, currency, moq, updated_at) VALUES (?, ?, ?, ?, 'CNY', ?, ?)"
    ).run(row.id, pr.minQty, pr.maxQty, pr.unitPriceMinor, pr.moq, now);
  }
  console.log(`  prices: ${p.code}`);
}

// 写入 FAQ（去重）
for (const [question, answer] of faqs) {
  const normalized = question.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  const existing = db.prepare("SELECT id, question FROM faqs ORDER BY updated_at DESC, id DESC").all() as Array<{ id: number; question: string }>;
  const match = existing.find((e) => e.question.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "") === normalized);
  if (match) {
    db.prepare("UPDATE faqs SET question = ?, answer = ?, updated_at = ? WHERE id = ?")
      .run(question, answer, now, match.id);
  } else {
    db.prepare("INSERT INTO faqs (question, answer, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)")
      .run(question, answer, now, now);
  }
}

console.log(`${faqs.length} FAQs`);
console.log("Done.");
db.close();
