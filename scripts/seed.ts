/**
 * 演示数据种子:建一份可直接对话的产品库与 FAQ,供培训演示与验收使用。
 *
 *   npx tsx scripts/seed.ts
 */
import "dotenv/config";
import { createPostgresDb } from "../src/db/postgres.js";
import { upsertProduct } from "../src/domain/postgres/products.js";
import { upsertFaq } from "../src/domain/postgres/faqs.js";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const db = await createPostgresDb(process.env.DATABASE_URL);

const products = [
  {
    code: "MUG-350",
    name: "陶瓷马克杯",
    description: "白色亚光釉,可定制 logo,适合企业礼品",
    spec: "350ml / 高 9.5cm / 单个净重 320g",
    imageUrl: "https://example.com/mug-350.jpg",
    priceRules: [
      { minQty: 1, maxQty: 99, unitPriceMinor: 1200, currency: "CNY", moq: 10 },
      { minQty: 100, maxQty: 499, unitPriceMinor: 1000, currency: "CNY", moq: 10 },
      { minQty: 500, maxQty: null, unitPriceMinor: 850, currency: "CNY", moq: 10 },
    ],
  },
  {
    code: "BTL-500",
    name: "不锈钢保温杯",
    description: "304 不锈钢双层真空,24 小时保温",
    spec: "500ml / 高 21cm",
    imageUrl: "https://example.com/btl-500.jpg",
    priceRules: [
      { minQty: 1, maxQty: 49, unitPriceMinor: 3500, currency: "CNY", moq: 5 },
      { minQty: 50, maxQty: null, unitPriceMinor: 2980, currency: "CNY", moq: 5 },
    ],
  },
  {
    code: "GLS-280",
    name: "双层玻璃杯",
    description: "高硼硅玻璃,耐热差 150℃",
    spec: "280ml",
    imageUrl: null,
    priceRules: [{ minQty: 20, maxQty: null, unitPriceMinor: 1800, currency: "CNY", moq: 20 }],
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

for (const product of products) {
  const result = await upsertProduct(db, product);
  console.log(result.ok ? `✓ 产品 ${product.code}` : `✗ 产品 ${product.code}:${result.errors.join(";")}`);
}
for (const [question, answer] of faqs) {
  await upsertFaq(db, { question, answer });
}
console.log(`✓ ${faqs.length} 条常见问题`);
console.log("\n完成。数据库: PostgreSQL");
await db.close();
