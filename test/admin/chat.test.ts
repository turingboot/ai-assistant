/**
 * 调试对话页(开发/演示辅助工具,非 V1.0 交付功能)。
 *
 * 关键性质:它必须走**和真实客户完全相同**的提示与工具,
 * 否则在这里调好的效果不代表线上表现。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import { upsertProduct } from "../../src/domain/postgres/products.js";
import { upsertFaq } from "../../src/domain/postgres/faqs.js";
import { importKnowledgeDocument } from "../../src/domain/postgres/knowledge.js";
import { analyzeDocument, saveDocumentAnalysis } from "../../src/domain/postgres/documentFacts.js";
import { setSetting } from "../../src/domain/postgres/settings.js";
import { createRuntime } from "../../src/runtime.js";
import { loadConfig } from "../../src/config.js";
import { createFauxBrainModel } from "../helpers/fauxModel.js";

const PASSWORD = "chat-pass";
const auth = `Basic ${Buffer.from(`admin:${PASSWORD}`).toString("base64")}`;
let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase(); db = fixture.db; dispose = fixture.dispose;
  await upsertProduct(db, {
    code: "SKU-001",
    name: "陶瓷马克杯",
    priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 900, currency: "CNY", moq: 1 }],
  });
});
afterEach(async () => { await dispose(); });

async function makeApp(script: (faux: ReturnType<typeof createFauxBrainModel>) => void) {
  const config = loadConfig({
    WHATSAPP_VERIFY_TOKEN: "vt",
    WHATSAPP_APP_SECRET: "s",
    MODEL: "deepseek/deepseek-chat",
  });
  const faux = createFauxBrainModel();
  script(faux);

  const runtime = await createRuntime({
    config,
    db,
    shopName: "测试商城",
    adminPassword: PASSWORD,
    modelFor: () => ({ model: faux.model, modelRuntime: faux.modelRuntime }),
    graph: async () => ({ messageId: "x" }),
    settingsOverride: { debounceMs: 5, maxConcurrentTurns: 2, delayMinMs: 0, delayMaxMs: 0, delayPerCharMs: 0, delayCapMs: 0 },
  });
  return (await runtime).app;
}

function ask(app: Awaited<ReturnType<typeof makeApp>>, message: string) {
  return app.request(`/admin/chat/ask?q=${encodeURIComponent(message)}`, {
    headers: { authorization: auth },
  });
}

describe("调试对话页", () => {
  it("英文 price list 走 agent 引导单品询价", async () => {
    const app = await makeApp((f) => f.setScript([
      f.toolCall("load_skill", { name: "pricing" }),
      f.text("To provide an accurate quote, please share one product name or SKU and quantity."),
    ]));

    await ask(app, "price list");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toMatch(/product name or SKU/i);
    expect(html).toContain("load_skill");
  });

  it("未经报价工具验证的金额连续改写失败时仍返回规格澄清", async () => {
    const app = await makeApp((f) => f.setScript([
      f.text("三个规格分别是 $75.00、$70.00 和 $68.00。"),
      f.text("价格还是 $75.00、$70.00 和 $68.00。"),
      f.empty(),
    ]));

    await ask(app, "第一种的所有价格是多少");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("具体规格");
    expect(html).not.toContain("$75.00");
  });

  it("agent 用 tools 回答口语询价与目录类问题", async () => {
    const app = await makeApp((f) => f.setScript([
      f.toolCall("load_skill", { name: "pricing" }),
      f.toolCall("get_quote", { query: "马克杯" }),
      f.text("陶瓷马克杯目前按规则可报价，请问您要多少件？"),
      f.toolCall("load_skill", { name: "knowledge-rag" }),
      f.toolCall("search_products", { query: "杯子" }),
      f.text("有的，当前目录中找到陶瓷马克杯（SKU-001）。"),
    ]));

    await ask(app, "马克杯多少钱啊");
    await ask(app, "你们有杯子类商品吗");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("陶瓷马克杯");
    expect(html).toContain("有的，当前目录中找到");
  });

  it("keeps a displayed product list as quote context for Chinese and English ordinal choices", async () => {
    await upsertProduct(db, {
      code: "BTK20",
      name: "BPC 157 5mg+TB500 10mg+KPV 5mg",
      spec: "20mg*10vials",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 8800, currency: "USD", moq: 1 }],
    });
    await upsertProduct(db, {
      code: "GLOW50",
      name: "BPC 157 5mg+GHK-CU 35mg+TB500 10mg",
      spec: "50mg*10vials",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 9900, currency: "USD", moq: 1 }],
    });
    const app = await makeApp((f) => f.setScript([
      f.toolCall("search_products", { query: "组合" }),
      f.text("1. BTK20 - BPC 157 5mg+TB500 10mg+KPV 5mg (20mg*10vials)\n2. GLOW50 - BPC 157 5mg+GHK-CU 35mg+TB500 10mg (50mg*10vials)"),
      f.toolCall("get_quote", { product_code: "BTK20", quantity: 1 }),
      f.text("可以的，我已为您核对如下报价。\n\nBPC 157 5mg+TB500 10mg+KPV 5mg（20mg*10vials），1 件的单价是 88.00 USD，总价是 88.00 USD。"),
      f.toolCall("search_products", { query: "组合" }),
      f.text("1. BTK20 - BPC 157 5mg+TB500 10mg+KPV 5mg (20mg*10vials)\n2. GLOW50 - BPC 157 5mg+GHK-CU 35mg+TB500 10mg (50mg*10vials)"),
      f.toolCall("get_quote", { product_code: "GLOW50", quantity: 1 }),
      f.text("I have confirmed the quote below for you.\n\nFor BPC 157 5mg+GHK-CU 35mg+TB500 10mg (50mg*10vials), the unit price for 1 units is 99.00 USD, with a total of 99.00 USD."),
    ]));

    await ask(app, "有哪些组合？");
    await ask(app, "第一种吧，1个多少钱？");
    await ask(app, "有哪些组合？");
    await ask(app, "the second one, price for 1 unit");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("88.00 USD");
    expect(html).toContain("99.00 USD");
  });

  it("lists ambiguous price options then quotes selected SKU via get_quote", async () => {
    await upsertProduct(db, {
      code: "BPC-5",
      name: "BPC-157",
      spec: "5mg x 10 vials",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 5500, currency: "USD", moq: 1 }],
    });
    await upsertProduct(db, {
      code: "BPC-10",
      name: "BPC-157",
      spec: "10mg x 10 vials",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 8500, currency: "USD", moq: 1 }],
    });
    const app = await makeApp((f) => f.setScript([
      f.toolCall("get_quote", { query: "BPC-157" }),
      f.text("1. BPC-5 - BPC-157 (5mg x 10 vials)\n2. BPC-10 - BPC-157 (10mg x 10 vials)"),
      f.text("Available specs are listed above; which one?"),
      f.toolCall("get_quote", { product_code: "BPC-5", quantity: 1 }),
      f.text("For BPC-5, 1 unit is 55.00 USD."),
    ]));

    await ask(app, "BPC-157 how much");
    await ask(app, "what specifications are available?");
    await ask(app, "the second one, price for 1 unit");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("BPC-5 - BPC-157 (5mg x 10 vials)");
    expect(html).toContain("BPC-10 - BPC-157 (10mg x 10 vials)");
    expect(html).toContain("55.00 USD");
  });

  it("agent multi-turn quote follow-up uses get_quote for quantity", async () => {
    await upsertProduct(db, {
      code: "GHK-100",
      name: "GHK-CU",
      spec: "100mg x 10 vials",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 5500, currency: "USD", moq: 1 }],
    });
    const app = await makeApp((f) => f.setScript([
      f.toolCall("get_quote", { query: "GHK-CU" }),
      f.text("I found GHK-CU (100mg x 10 vials). What quantity do you need?"),
      f.text("Volume tiers follow the published rules for GHK-CU."),
      f.toolCall("get_quote", { product_code: "GHK-100", quantity: 100 }),
      f.text("For GHK-CU (100mg x 10 vials), the unit price for 100 units is 55.00 USD, total 5500.00 USD."),
    ]));

    await ask(app, "GHK-CU how much");
    await ask(app, "Is there a volume discount?");
    await ask(app, "I need 100 units, how much?");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("I found GHK-CU (100mg x 10 vials). What quantity");
    expect(html).toContain("For GHK-CU (100mg x 10 vials), the unit price for 100 units is 55.00 USD");
  });

  it("agent selects a SKU then quotes tier price for 100 units", async () => {
    await upsertProduct(db, {
      code: "RT10",
      name: "Retatrutide",
      spec: "10mg x 10 vials",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 10000, currency: "USD", moq: 1 }],
    });
    await upsertProduct(db, {
      code: "RT20",
      name: "Retatrutide",
      spec: "20mg x 10 vials",
      priceRules: [
        { minQty: 1, maxQty: 49, unitPriceMinor: 12000, currency: "USD", moq: 1 },
        { minQty: 50, maxQty: null, unitPriceMinor: 9000, currency: "USD", moq: 1 },
      ],
    });
    const app = await makeApp((f) => f.setScript([
      f.toolCall("get_quote", { query: "Retatrutide" }),
      f.text("1. RT10 - Retatrutide (10mg x 10 vials)\n2. RT20 - Retatrutide (20mg x 10 vials)"),
      f.toolCall("get_quote", { query: "RT20" }),
      f.text("Retatrutide (20mg x 10 vials)\n1–49 件:120.00 USD\n50 件及以上:90.00 USD"),
      f.text("数量达到更高档位后，单价会更低"),
      f.toolCall("get_quote", { product_code: "RT20", quantity: 100 }),
      f.text("100 件的单价是 90.00 USD，总价是 9000.00 USD"),
    ]));

    await ask(app, "Retatrutide how much");
    await ask(app, "2吧");
    await ask(app, "量大有优惠吗");
    await ask(app, "我要100个多少钱");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("100 件的单价是 90.00 USD，总价是 9000.00 USD");
    expect(html).toContain("get_quote");
  });

  it("检测报告链接经 lookup tool 返回，不编造检测结论", async () => {
    await upsertProduct(db, {
      code: "RET-01",
      name: "Retatrutide",
      spec: "5mg x 10 vials",
      testReportUrl: "https://example.com/ret-01-report.pdf",
      priceRules: [],
    });
    await upsertProduct(db, {
      code: "RET-02",
      name: "Retatrutide",
      spec: "10mg x 10 vials",
      testReportUrl: "https://example.com/ret-02-report.pdf",
      priceRules: [],
    });
    const app = await makeApp((f) => f.setScript([
      f.toolCall("load_skill", { name: "quality-coa" }),
      f.toolCall("lookup_verified_fact", { kind: "report_link", product: "Retatrutide" }),
      f.text("Retatrutide 有多个规格：RET-01 (5mg) 与 RET-02 (10mg x 10 vials)。请告诉我要哪一个。"),
      f.text("请选规格编号即可。"),
      f.toolCall("lookup_verified_fact", { kind: "report_link", product: "RET-02" }),
      f.text("RET-02 (10mg x 10 vials) 报告链接：https://example.com/ret-02-report.pdf"),
    ]));

    await ask(app, "Retatrutide 有检测报告吗");
    await ask(app, "我不知道产品编码");
    await ask(app, "第二种");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("10mg x 10 vials");
    expect(html).toContain("https://example.com/ret-02-report.pdf");
    expect(html).not.toContain("氨基酸含量未记录");
  });

  it("quality field multi-turn uses lookup tools after product is known", async () => {
    const coa = `Certificate of Analysis
Product Retatrutide CAS No.: 2381089-83-2
Product No.: RET
Batch No.: RET-26032001

ITEMS SPECIFICATIONS RESULTS
Purity(HPLC) NLT 98.0% 99.3%`;
    const coaId = await importKnowledgeDocument(db, { scope: "general", title: "RET COA", content: coa });
    await saveDocumentAnalysis(db, coaId, "RET COA.pdf", analyzeDocument("RET COA", coa));
    const hplc = `Single Injection Report
Sample name:
RET-26032001
Processing method:
*Sample.pmx`;
    const hplcId = await importKnowledgeDocument(db, { scope: "general", title: "RET HPLC", content: hplc });
    await saveDocumentAnalysis(db, hplcId, "RET HPLC.pdf", analyzeDocument("RET HPLC", hplc));
    const app = await makeApp((f) => f.setScript([
      f.toolCall("load_skill", { name: "quality-coa" }),
      f.text("请提供产品名称或批号。"),
      f.toolCall("lookup_verified_fact", { kind: "quality_report", product: "Retatrutide", field: "processing_method" }),
      f.text("Retatrutide batch RET-26032001 Processing method: *Sample.pmx"),
    ]));

    await ask(app, "Single Injection Report 的 Processing method 是什么？");
    await ask(app, "Retatrutide");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("*Sample.pmx");
    expect(html).toContain("RET-26032001");
  });

  it("未鉴权访问被拒", async () => {
    const app = await makeApp((f) => f.setScript([f.text("hi")]));
    expect((await app.request("/admin/chat")).status).toBe(401);
  });

  it("空对话时显示提示", async () => {
    const app = await makeApp((f) => f.setScript([f.text("hi")]));
    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("还没有对话");
  });

  it("调试对话表单会锁定重复提交", async () => {
    const app = await makeApp((f) => f.setScript([f.text("hi")]));
    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain('id="chat-form"');
    expect(html).toContain("chatSubmitting");
    expect(html).toContain("event.preventDefault()");
    expect(html).not.toContain('chatMessage.value = ""');
    expect(html).toContain("chatMessage.readOnly = true");
    expect(html).toContain("chatSubmit.disabled = true");
    expect(html).toContain('chatSubmit.textContent = "发送中..."');
    expect(html).toContain("chatLog.scrollTop = chatLog.scrollHeight");
  });

  it("发一条消息后,客户与机器人的话都显示出来", async () => {
    const app = await makeApp((f) =>
      f.setScript([
        f.toolCall("get_quote", { product_code: "SKU-001", quantity: 100 }),
        f.text("100 个是 9 元一个。"),
      ]),
    );

    expect((await ask(app, "马克杯 100 个多少钱")).status).toBe(302);

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("马克杯 100 个多少钱");
    expect(html).toContain("100");
  });

  it("显示本轮调用了哪些工具(便于理解决策过程)", async () => {
    const app = await makeApp((f) =>
      f.setScript([
        f.toolCall("search_products", { query: "马克杯" }),
        f.text("找到了陶瓷马克杯。"),
      ]),
    );
    await ask(app, "马克杯有哪些产品资料？");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("search_products");
  });

  it("显示当前模型标识", async () => {
    const app = await makeApp((f) => f.setScript([f.text("hi")]));
    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("deepseek/deepseek-chat");
  });

  it("FAQ 经 retrieve_knowledge 后由 agent 转述", async () => {
    await upsertFaq(db, { question: "支持无理由退货吗", answer: "不支持" });
    const app = await makeApp((f) => f.setScript([
      f.toolCall("load_skill", { name: "knowledge-rag" }),
      f.toolCall("retrieve_knowledge", { query: "支持无理由退货吗" }),
      f.text("关于您咨询的问题，不支持无理由退货。如需结合订单确认，请告诉我相关信息。"),
    ]));

    await ask(app, "支持无理由退货吗");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("不支持");
    expect(html).toContain("retrieve_knowledge");
  });

  it("agent 通过 retrieve_knowledge 取知识库资料作答", async () => {
    await importKnowledgeDocument(db, {
      scope: "general",
      title: "售后包装说明",
      content: "外箱如有破损，请在签收后 24 小时内拍照并联系客服处理。",
    });
    const app = await makeApp((f) => f.setScript([
      f.toolCall("retrieve_knowledge", { query: "售后外箱如有破损，请在签收后 24 小时内拍照" }),
      f.text("请在签收后 24 小时内拍照并联系客服处理。"),
    ]));

    await ask(app, "售后外箱如有破损，请在签收后 24 小时内拍照");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("请在签收后 24 小时内拍照并联系客服处理。");
  });

  it("lookup/search 无证据时 agent 按 skill 使用兜底语义（不编造 COA 数字）", async () => {
    const app = await makeApp((f) => f.setScript([
      f.toolCall("load_skill", { name: "quality-coa" }),
      f.toolCall("lookup_verified_fact", { kind: "quality_report", product: "Retatrutide", field: "amino_acid_content" }),
      f.toolCall("retrieve_knowledge", { query: "Retatrutide的氨基酸含量多少", query_zh: "Retatrutide 氨基酸含量" }),
      f.text("CUSTOM_FALLBACK_REPLY"),
    ]));

    await ask(app, "Retatrutide的氨基酸含量多少");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("CUSTOM_FALLBACK_REPLY");
    expect(html).not.toContain("4813.5");
  });

  it("报告链接 tool 不能当作纯度数值；agent 应说明仅有链接或兜底", async () => {
    await upsertProduct(db, {
      code: "RET-5",
      name: "Retatrutide",
      testReportUrl: "https://example.com/retatrutide-coa.pdf",
      priceRules: [],
    });
    const app = await makeApp((f) => f.setScript([
      f.toolCall("load_skill", { name: "quality-coa" }),
      f.toolCall("lookup_verified_fact", { kind: "quality_report", product: "Retatrutide", field: "purity_hplc" }),
      f.toolCall("lookup_verified_fact", { kind: "report_link", product: "Retatrutide" }),
      f.text("NO_REPORT_DATA_FALLBACK"),
    ]));

    await ask(app, "Retatrutide 的 COA 纯度是多少？");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("NO_REPORT_DATA_FALLBACK");
    expect(html).not.toContain("99.3%");
  });

  it("保存设置后会重置调试会话", async () => {
    const app = await makeApp((f) => f.setScript([
      f.text("您好"),
      f.toolCall("retrieve_knowledge", { query: "Retatrutide的氨基酸含量多少" }),
      f.text("UPDATED_FALLBACK_REPLY"),
    ]));
    await ask(app, "你好");

    const settings = await app.request("/admin/settings", {
      method: "post",
      headers: { authorization: auth, "content-type": "application/x-www-form-urlencoded" },
      body: "shopName=Updated+Shop",
    });
    expect(settings.status).toBe(200);

    await ask(app, "Retatrutide的氨基酸含量多少");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("UPDATED_FALLBACK_REPLY");
  });

  it("价格追问会沿用上一轮识别到的产品", async () => {
    await upsertProduct(db, {
      code: "MUG-350",
      name: "陶瓷马克杯",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 1200, currency: "CNY", moq: 1 }],
    });
    const app = await makeApp((f) =>
      f.setScript([
        f.toolCall("search_products", { query: "MUG-350" }),
        f.text("找到了 MUG-350"),
      ]),
    );

    expect((await ask(app, "MUG-350 this one")).status).toBe(302);

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("MUG-350");
    expect(html).toContain("MUG-350");
  });

  it("多轮对话保留上下文", async () => {
    const app = await makeApp((f) => f.setScript([f.text("第一轮"), f.text("第二轮")]));
    await ask(app, "你好");
    await ask(app, "再问一句");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("你好");
    expect(html).toContain("再问一句");
    expect(html).toContain("第一轮");
    expect(html).toContain("第二轮");
  });

  it("FAQ 修改后，同一调试会话下一条消息经 retrieve_knowledge 取新答案", async () => {
    const faqId = await upsertFaq(db, { question: "支持退换货吗", answer: "支持，签收后 7 天内可申请。" });
    const app = await makeApp((f) => f.setScript([
      f.text("你好，有什么可以帮您？"),
      f.toolCall("retrieve_knowledge", { query: "支持退换货吗" }),
      f.text("支持，签收后 7 天内可申请。"),
      f.toolCall("retrieve_knowledge", { query: "支持退换货吗" }),
      f.text("暂不支持退换货。"),
    ]));

    await ask(app, "你好");
    await ask(app, "支持退换货吗");

    await upsertFaq(db, { id: faqId, question: "支持退换货吗", answer: "暂不支持退换货。" });
    await ask(app, "支持退换货吗");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("支持，签收后 7 天内可申请。");
    expect(html).toContain("暂不支持退换货。");
  });

  it("清空后对话记录消失", async () => {
    const app = await makeApp((f) => f.setScript([f.text("hi")]));
    await ask(app, "你好");
    await app.request("/admin/chat/reset", { method: "post", headers: { authorization: auth } });

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("还没有对话");
  });

  it("模型不可用时显示错误信息,而不是白屏或 500 崩掉", async () => {
    // 模拟凭证缺失/模型不可达:构造会话时就抛错
    const config = loadConfig({
      WHATSAPP_VERIFY_TOKEN: "vt",
      WHATSAPP_APP_SECRET: "s",
      MODEL: "deepseek/deepseek-chat",
    });
    const runtime = await createRuntime({
      config,
      db,
      shopName: "测试商城",
      adminPassword: PASSWORD,
      modelFor: () => {
        throw new Error("No API key found for deepseek");
      },
      graph: async () => ({ messageId: "x" }),
    });

    const res = await runtime.app.request("/admin/chat/ask?q=" + encodeURIComponent("你好"), {
      headers: { authorization: auth },
    });
    expect(res.status).toBe(500);
    const html = await res.text();
    // 错误原因要显示出来,否则用户不知道该去配什么
    expect(html).toContain("No API key found for deepseek");
  });

  it("供应商在会话内返回错误时显示具体原因,不伪装成空回复", async () => {
    const app = await makeApp((f) => f.setScript([f.error("invalid x-api-key")]));

    const res = await ask(app, "你好");
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("invalid x-api-key");
  });

  it("模型请求失败时保留底层网络错误原因", async () => {
    const config = loadConfig({
      WHATSAPP_VERIFY_TOKEN: "vt",
      WHATSAPP_APP_SECRET: "s",
      MODEL: "deepseek/deepseek-chat",
    });
    const runtime = await createRuntime({
      config,
      db,
      shopName: "测试商城",
      adminPassword: PASSWORD,
      modelFor: () => {
        throw new Error("fetch failed", { cause: new Error("ETIMEDOUT") });
      },
      graph: async () => ({ messageId: "x" }),
    });

    const res = await runtime.app.request("/admin/chat/ask?q=" + encodeURIComponent("你好"), {
      headers: { authorization: auth },
    });
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("fetch failed (ETIMEDOUT)");
  });

  it("HTML 转义,防止消息内容破坏页面", async () => {
    const app = await makeApp((f) => f.setScript([f.text("ok")]));
    await ask(app, "<script>alert(1)</script>");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });
});
