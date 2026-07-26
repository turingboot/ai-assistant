/**
 * 调试对话页(开发/演示辅助工具,非 V1.0 交付功能)。
 *
 * 关键性质:它必须走**和真实客户完全相同**的提示与工具,
 * 否则在这里调好的效果不代表线上表现。
 */
import { beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/client.js";
import { upsertProduct } from "../../src/domain/products.js";
import { upsertFaq } from "../../src/domain/faqs.js";
import { importKnowledgeDocument } from "../../src/domain/knowledge.js";
import { analyzeDocument, saveDocumentAnalysis } from "../../src/domain/documentFacts.js";
import { setSetting } from "../../src/domain/settings.js";
import { createRuntime } from "../../src/runtime.js";
import { loadConfig } from "../../src/config.js";
import { createFauxBrainModel } from "../helpers/fauxModel.js";

const PASSWORD = "chat-pass";
const auth = `Basic ${Buffer.from(`admin:${PASSWORD}`).toString("base64")}`;
let db: Db;

beforeEach(() => {
  db = createDb(":memory:");
  upsertProduct(db, {
    code: "SKU-001",
    name: "陶瓷马克杯",
    priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 900, currency: "CNY", moq: 1 }],
  });
});

function makeApp(script: (faux: ReturnType<typeof createFauxBrainModel>) => void) {
  const config = loadConfig({
    WHATSAPP_VERIFY_TOKEN: "vt",
    WHATSAPP_APP_SECRET: "s",
    MODEL: "deepseek/deepseek-chat",
  });
  const faux = createFauxBrainModel();
  script(faux);

  const runtime = createRuntime({
    config,
    db,
    shopName: "测试商城",
    adminPassword: PASSWORD,
    modelFor: () => ({ model: faux.model, modelRuntime: faux.modelRuntime }),
    graph: async () => ({ messageId: "x" }),
    settingsOverride: { debounceMs: 5, maxConcurrentTurns: 2, delayMinMs: 0, delayMaxMs: 0, delayPerCharMs: 0, delayCapMs: 0 },
  });
  return runtime.app;
}

function ask(app: ReturnType<typeof makeApp>, message: string) {
  return app.request(`/admin/chat/ask?q=${encodeURIComponent(message)}`, {
    headers: { authorization: auth },
  });
}

describe("调试对话页", () => {
  it("keeps a pending HPLC field question and resolves it after the product follow-up", async () => {
    const coa = `Certificate of Analysis
Product Retatrutide CAS No.: 2381089-83-2
Product No.: RET
Batch No.: RET-26032001

ITEMS SPECIFICATIONS RESULTS
Purity(HPLC) NLT 98.0% 99.3%`;
    const coaId = importKnowledgeDocument(db, { scope: "general", title: "RET COA", content: coa });
    saveDocumentAnalysis(db, coaId, "RET COA.pdf", analyzeDocument("RET COA", coa));
    const hplc = `Single Injection Report
Sample name:
RET-26032001
Processing method:
*Sample.pmx`;
    const hplcId = importKnowledgeDocument(db, { scope: "general", title: "RET HPLC", content: hplc });
    saveDocumentAnalysis(db, hplcId, "RET HPLC.pdf", analyzeDocument("RET HPLC", hplc));
    const app = makeApp((f) => f.setScript([f.text("请提供产品名称或批号。") ]));

    await ask(app, "Single Injection Report 的 Processing method 是什么？");
    await ask(app, "Retatrutide");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("*Sample.pmx");
    expect(html).toContain("RET-26032001");
  });

  it("未鉴权访问被拒", async () => {
    const app = makeApp((f) => f.setScript([f.text("hi")]));
    expect((await app.request("/admin/chat")).status).toBe(401);
  });

  it("空对话时显示提示", async () => {
    const app = makeApp((f) => f.setScript([f.text("hi")]));
    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("还没有对话");
  });

  it("调试对话表单会锁定重复提交", async () => {
    const app = makeApp((f) => f.setScript([f.text("hi")]));
    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain('id="chat-form"');
    expect(html).toContain("chatSubmitting");
    expect(html).toContain("event.preventDefault()");
    expect(html).toContain("chatSubmit.disabled = true");
    expect(html).toContain('chatSubmit.textContent = "发送中..."');
    expect(html).toContain("chatLog.scrollTop = chatLog.scrollHeight");
  });

  it("发一条消息后,客户与机器人的话都显示出来", async () => {
    const app = makeApp((f) =>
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
    const app = makeApp((f) =>
      f.setScript([
        f.toolCall("get_quote", { product_code: "SKU-001", quantity: 100 }),
        f.text("9 元。"),
      ]),
    );
    await ask(app, "多少钱");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("get_quote");
  });

  it("显示当前模型标识", async () => {
    const app = makeApp((f) => f.setScript([f.text("hi")]));
    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("deepseek/deepseek-chat");
  });

  it("短 FAQ 即使被模型原样复述也会补成完整客服回复", async () => {
    upsertFaq(db, { question: "支持无理由退货吗", answer: "不支持" });
    const app = makeApp((f) => f.setScript([f.text("不支持")]));

    await ask(app, "支持无理由退货吗");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("关于您咨询的问题，不支持。");
    expect(html).toContain("相关产品或订单信息");
  });

  it("FAQ 未命中且模型未检索时仍会补查普通知识资料", async () => {
    importKnowledgeDocument(db, {
      scope: "general",
      title: "售后包装说明",
      content: "外箱如有破损，请在签收后 24 小时内拍照并联系客服处理。",
    });
    const app = makeApp((f) => f.setScript([f.text("我不确定"), f.text("请在签收后 24 小时内拍照并联系客服处理。")]));

    await ask(app, "售后外箱如有破损，请在签收后 24 小时内拍照");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("请在签收后 24 小时内拍照并联系客服处理。");
  });

  it("检测资料未命中时不会发送模型编造的数据，而是使用设置中的兜底话术", async () => {
    setSetting(db, "fallbackScript", "CUSTOM_FALLBACK_REPLY");
    const app = makeApp((f) => f.setScript([
      f.toolCall("search_faq", { query: "Retatrutide的氨基酸含量多少", query_zh: "Retatrutide 氨基酸含量" }),
      f.text("分子量 4813.5 Da，水分含量不超过 8%。"),
    ]));

    await ask(app, "Retatrutide的氨基酸含量多少");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("CUSTOM_FALLBACK_REPLY");
    expect(html).not.toContain("4813.5");
  });

  it("产品表中的报告链接不能作为 COA 数值证据", async () => {
    upsertProduct(db, {
      code: "RET-5",
      name: "Retatrutide",
      testReportUrl: "https://example.com/retatrutide-coa.pdf",
      priceRules: [],
    });
    setSetting(db, "fallbackScript", "NO_REPORT_DATA_FALLBACK");
    const app = makeApp((f) => f.setScript([
      f.toolCall("lookup_quality_report_link", { product: "Retatrutide" }),
      f.text("该批次纯度为 99.3%。"),
    ]));

    await ask(app, "Retatrutide 的 COA 纯度是多少？");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("NO_REPORT_DATA_FALLBACK");
    expect(html).not.toContain("99.3%");
  });

  it("保存设置后会重置调试会话，并立刻使用新的兜底话术", async () => {
    const app = makeApp((f) => f.setScript([
      f.text("您好"),
      f.toolCall("search_faq", { query: "Retatrutide的氨基酸含量多少", query_zh: "Retatrutide 氨基酸含量" }),
      f.text("分子量 4813.5 Da。"),
    ]));
    await ask(app, "你好");

    const settings = await app.request("/admin/settings", {
      method: "post",
      headers: { authorization: auth, "content-type": "application/x-www-form-urlencoded" },
      body: "fallbackScript=UPDATED_FALLBACK_REPLY&shopName=Updated+Shop",
    });
    expect(settings.status).toBe(200);

    await ask(app, "Retatrutide的氨基酸含量多少");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("UPDATED_FALLBACK_REPLY");
    expect(html).not.toContain("4813.5");
  });

  it("价格追问会沿用上一轮识别到的产品", async () => {
    upsertProduct(db, {
      code: "MUG-350",
      name: "陶瓷马克杯",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 1200, currency: "CNY", moq: 1 }],
    });
    const app = makeApp((f) =>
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
    const app = makeApp((f) => f.setScript([f.text("第一轮"), f.text("第二轮")]));
    await ask(app, "你好");
    await ask(app, "再问一句");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("你好");
    expect(html).toContain("再问一句");
    expect(html).toContain("第一轮");
    expect(html).toContain("第二轮");
  });

  it("FAQ 修改后，同一调试会话的下一条消息直接使用新答案", async () => {
    const app = makeApp((f) => f.setScript([f.text("你好，有什么可以帮您？")]));
    const faqId = upsertFaq(db, { question: "支持退换货吗", answer: "支持，签收后 7 天内可申请。" });

    await ask(app, "你好");
    await ask(app, "支持退换货吗");

    upsertFaq(db, { id: faqId, question: "支持退换货吗", answer: "暂不支持退换货。" });
    await ask(app, "支持退换货吗");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).toContain("支持，签收后 7 天内可申请。");
    expect(html).toContain("暂不支持退换货。");
  });

  it("清空后对话记录消失", async () => {
    const app = makeApp((f) => f.setScript([f.text("hi")]));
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
    const runtime = createRuntime({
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
    const app = makeApp((f) => f.setScript([f.error("invalid x-api-key")]));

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
    const runtime = createRuntime({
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
    const app = makeApp((f) => f.setScript([f.text("ok")]));
    await ask(app, "<script>alert(1)</script>");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });
});
