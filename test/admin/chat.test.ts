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
    expect(html).toContain("chatSubmit.disabled = true");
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
    expect(html).toContain("9 元一个");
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

  it("HTML 转义,防止消息内容破坏页面", async () => {
    const app = makeApp((f) => f.setScript([f.text("ok")]));
    await ask(app, "<script>alert(1)</script>");

    const html = await (await app.request("/admin/chat", { headers: { authorization: auth } })).text();
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });
});
