/**
 * T8:管理后台(SPEC FR5.6 / FR4 / AC8)。
 *
 * 最小可用:单密码登录 + 产品/价格/FAQ 增删改查 + 导入 + 转人工列表 + 设置。
 * 核心断言是 AC8:后台改价后**不重启**,下一次报价立刻用新价。
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import { createAdminApp } from "../../src/admin/server.js";
import { quoteForProduct, upsertProduct } from "../../src/domain/postgres/products.js";
import { listFaqs } from "../../src/domain/postgres/faqs.js";
import { createEscalation, listEscalations } from "../../src/domain/postgres/escalations.js";
import { getSetting } from "../../src/domain/postgres/settings.js";
import { createPriceVersion, publishPriceVersion } from "../../src/domain/postgres/priceVersions.js";
import { importKnowledgeDocument } from "../../src/domain/postgres/knowledge.js";
import { analyzeDocument, saveDocumentAnalysis } from "../../src/domain/postgres/documentFacts.js";
import { recordInbound, recordOutbound } from "../../src/domain/postgres/conversations.js";

const PASSWORD = "admin-pass";
let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase(); db = fixture.db; dispose = fixture.dispose;
});
afterEach(async () => { await dispose(); });

async function createApp() {
  return createAdminApp({ db, password: PASSWORD });
}

const auth = `Basic ${Buffer.from(`admin:${PASSWORD}`).toString("base64")}`;

async function get(path: string, withAuth = true) {
  return (await createApp()).request(path, withAuth ? { headers: { authorization: auth } } : {});
}

function form(instance: Awaited<ReturnType<typeof createApp>>, path: string, fields: Record<string, string>) {
  return instance.request(path, {
    method: "POST",
    headers: { authorization: auth, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

describe("鉴权(SPEC Q3:最小实现)", () => {
  it("无凭证访问被拒", async () => {
    expect((await get("/admin/products", false)).status).toBe(401);
  });

  it("密码错误被拒", async () => {
    const bad = `Basic ${Buffer.from("admin:wrong").toString("base64")}`;
    const res = await (await createApp()).request("/admin/products", { headers: { authorization: bad } });
    expect(res.status).toBe(401);
  });

  it("凭证正确可访问", async () => {
    expect((await get("/admin/products")).status).toBe(200);
  });

  it("浏览器访问跳转到站内登录页，登录后使用会话访问后台", async () => {
    const instance = await createApp();
    const redirect = await instance.request("/admin/faqs", { headers: { accept: "text/html" } });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("/admin/login");

    const login = await instance.request("/admin/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: "admin", password: PASSWORD }).toString(),
    });
    expect(login.status).toBe(303);
    expect(login.headers.get("location")).toBe("/admin/products");
    const cookie = login.headers.get("set-cookie")?.split(";", 1)[0];
    expect(cookie).toBeTruthy();
    expect((await instance.request("/admin/faqs", { headers: { accept: "text/html", cookie: cookie! } })).status).toBe(200);

    const logout = await instance.request("/admin/logout", { method: "POST", headers: { cookie: cookie! } });
    expect(logout.status).toBe(303);
    expect(logout.headers.get("location")).toBe("/admin/login");
    expect((await instance.request("/admin/faqs", { headers: { accept: "text/html", cookie: cookie! } })).status).toBe(302);
  });

  it("所有管理路由都受保护", async () => {
    for (const path of ["/admin/products", "/admin/faqs", "/admin/escalations", "/admin/settings"]) {
      expect((await get(path, false)).status).toBe(401);
    }
  });
});

describe("产品与价格规则 CRUD(FR5.6)", () => {
  it("新增产品带阶梯价", async () => {
    const instance = await createApp();
    const res = await form(instance, "/admin/products", {
      code: "SKU-001",
      name: "陶瓷马克杯",
      description: "白色亚光釉",
      spec: "350ml",
      imageUrl: "",
      rules: "1|99|12.00|CNY|10\n100||9.00|CNY|10",
    });

    expect(res.status).toBe(302);
    expect(quoteForProduct(db, "SKU-001", 150)).toMatchObject({ status: "ok", unitPriceMinor: 900 });
  });

  it("列表页显示已有产品", async () => {
    upsertProduct(db, { code: "SKU-X", name: "列表测试品", priceRules: [] });
    const html = await (await get("/admin/products")).text();
    expect(html).toContain("SKU-X");
    expect(html).toContain("列表测试品");
    expect(html).toContain("openProductEdit");
  });

  it("same-name products remain separate on the current page and share edited descriptions", async () => {
    upsertProduct(db, { code: "SAME-1", name: "Same product", description: "Old description", priceRules: [] });
    upsertProduct(db, { code: "SAME-2", name: "Same product", description: "Old description", priceRules: [] });

    const html = await (await get("/admin/products")).text();
    expect(html).not.toContain('class="product-name-group"');
    expect(html.match(/<td>Same product<div class="hint">/g)).toHaveLength(2);

    const response = await form(await createApp(), "/admin/products", {
      code: "SAME-1",
      name: "Same product",
      description: "New description",
      rules: "",
    });
    expect(response.status).toBe(302);
    expect(db.prepare("SELECT description FROM products WHERE code = ?").get("SAME-1")).toMatchObject({ description: "New description" });
    expect(db.prepare("SELECT description FROM products WHERE code = ?").get("SAME-2")).toMatchObject({ description: "New description" });
  });

  it("waits for catalog refresh before acknowledging a product edit", async () => {
    const events: string[][] = [];
    const instance = await createAdminApp({
      db,
      password: PASSWORD,
      onCatalogChanged: async (codes) => {
        await Promise.resolve();
        events.push([...(codes ?? [])]);
      },
    });
    const response = await form(instance, "/admin/products", {
      code: "AP10",
      name: "Adipotide",
      description: "healing medicine",
      rules: "",
    });
    expect(response.status).toBe(302);
    expect(events).toEqual([["AP10"]]);
  });

  it("产品编辑页预填产品信息和价格档位", async () => {
    upsertProduct(db, {
      code: "SKU-EDIT",
      name: "编辑测试品",
      description: "描述",
      spec: "规格",
      imageUrl: "https://example.com/image.png",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 990, currency: "CNY", moq: 1 }],
    });
    const html = await (await get("/admin/products/edit?code=SKU-EDIT")).text();
    expect(html).toContain("编辑测试品");
    expect(html).toContain("1||9.90|CNY|1");
    expect(html).toContain('action="/admin/products"');
  });

  it("规则非法时返回错误页而不是写入脏数据", async () => {
    const instance = await createApp();
    const res = await form(instance, "/admin/products", {
      code: "SKU-BAD",
      name: "重叠品",
      rules: "1|100|10.00|CNY|\n50|200|8.00|CNY|",
    });

    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/重叠/);
    expect(quoteForProduct(db, "SKU-BAD", 10)).toMatchObject({ status: "product_not_found" });
  });

  it("删除产品", async () => {
    upsertProduct(db, { code: "SKU-DEL", name: "待删除", priceRules: [] });
    await form(await createApp(), "/admin/products/delete", { code: "SKU-DEL" });
    expect(quoteForProduct(db, "SKU-DEL", 1)).toMatchObject({ status: "product_not_found" });
  });
});

describe("AC8:改价即时生效,无需重启", () => {
  it("后台改价后,下一次报价立刻用新价", async () => {
    const instance = await createApp();
    await form(instance, "/admin/products", {
      code: "SKU-001",
      name: "马克杯",
      rules: "1||12.00|CNY|",
    });
    expect(quoteForProduct(db, "SKU-001", 10)).toMatchObject({ unitPriceMinor: 1200 });

    // 同一个进程、同一个 app 实例,不做任何缓存失效操作
    await form(instance, "/admin/products", {
      code: "SKU-001",
      name: "马克杯",
      rules: "1||7.77|CNY|",
    });
    expect(quoteForProduct(db, "SKU-001", 10)).toMatchObject({ unitPriceMinor: 777 });
  });
});

describe("WhatsApp 会话重置", () => {
  it("只清除指定手机号的历史并通知运行时丢弃缓存", async () => {
    await recordInbound(db, { waId: "8613900000001", wamid: "reset-admin-a-in", text: "old A", ts: Date.now() - 2_000 });
    await recordOutbound(db, { waId: "8613900000001", text: "old A reply" });
    await recordInbound(db, { waId: "8613900000002", wamid: "reset-admin-b-in", text: "keep B", ts: Date.now() - 2_000 });
    await recordOutbound(db, { waId: "8613900000002", text: "keep B reply" });
    let notified = "";
    const instance = await createAdminApp({ db, password: PASSWORD, onConversationReset: (waId) => { notified = waId; } });

    const response = await form(instance, "/admin/conversations/reset", { waId: "+86 139 0000 0001" });
    expect(response.status).toBe(200);
    expect(notified).toBe("8613900000001");
    expect((await db.query("SELECT wa_id FROM messages WHERE wa_id = $1", ["8613900000001"])).rows).toHaveLength(0);
    expect((await db.query("SELECT wa_id FROM messages WHERE wa_id = $1", ["8613900000002"])).rows).toHaveLength(2);
  });
});

describe("PDF 价格表审核", () => {
  const priceItem = (sku: string, priceUsdMinor: number) => ({
    sku,
    productName: sku,
    specification: "1 pack",
    priceUsdMinor,
    priceTier20Minor: null,
    priceTier50Minor: null,
    testReportUrl: null,
    sourcePage: 1,
    sourceRowBbox: [0, 0, 1, 1] as [number, number, number, number],
    parseConfidence: 1,
  });

  it("审核页不预先展示无变化差异,覆盖旧价格时才用弹窗二次确认", async () => {
    const first = createPriceVersion(db, { filename: "base.pdf", storagePath: "base.pdf", sha256: "base", fileSize: 1 }, "native", [priceItem("UNCHANGED", 1000), priceItem("CONFLICT", 2000)], "test");
    publishPriceVersion(db, first.versionId);
    const second = createPriceVersion(db, { filename: "next.pdf", storagePath: "next.pdf", sha256: "next", fileSize: 1 }, "native", [priceItem("UNCHANGED", 1000), priceItem("CONFLICT", 2500), priceItem("NEW", 3000)], "test");

    const html = await (await get(`/admin/products/price-pdf/review?id=${second.versionId}`)).text();

    expect(html).not.toContain("与当前产品列表的差异");
    expect(html).not.toContain("无变化");
    expect(html).toContain('id="price-publish-confirm"');
    expect(html).toContain("确认覆盖已有价格");
    expect(html).toContain("CONFLICT");
    expect(html).toContain("Price $20.00");
    expect(html).toContain("Price $25.00");
  });

  it("只有新 SKU 时直接按首次识别流程发布,不显示二次确认弹窗", async () => {
    const version = createPriceVersion(db, { filename: "new.pdf", storagePath: "new.pdf", sha256: "new", fileSize: 1 }, "native", [priceItem("NEW-ONLY", 3000)], "test");

    const html = await (await get(`/admin/products/price-pdf/review?id=${version.versionId}`)).text();

    expect(html).toContain("NEW-ONLY");
    expect(html).not.toContain('id="price-publish-confirm"');
    const imported = await (await get(`/admin/products/price-pdf/review?id=${version.versionId}&notice=imported`)).text();
    expect(imported).toContain("价格表已导入为草稿");
  });

  it("审核页取消返回统一资料导入,同名合并且改名同步同名行", async () => {
    const version = createPriceVersion(db, { filename: "same-name.pdf", storagePath: "same-name.pdf", sha256: "same-name", fileSize: 1 }, "native", [
      { ...priceItem("SAME-1", 1000), productName: "Same name" },
      { ...priceItem("SAME-2", 1100), productName: "Same name" },
    ], "test");

    const review = await (await get(`/admin/products/price-pdf/review?id=${version.versionId}`)).text();
    expect(review).toContain('action="/admin/products/price-pdf/cancel"');
    expect(review.match(/class="price-product product-name-group"/g)).toHaveLength(1);
    expect(review).toContain('rowspan="2"');

    const firstId = (db.prepare("SELECT id FROM price_version_items WHERE price_version_id = ? ORDER BY id LIMIT 1").get(version.versionId) as { id: number }).id;
    const response = await form(await createApp(), "/admin/products/price-pdf/edit", {
      id: String(firstId),
      versionId: String(version.versionId),
      sku: "SAME-1",
      productName: "Renamed",
      specification: "1 pack",
      priceUsd: "10.00",
      price20: "",
      price50: "",
      report: "",
    });
    expect(response.status).toBe(303);
    expect(db.prepare("SELECT product_name AS productName FROM price_version_items WHERE price_version_id = ? ORDER BY id").all(version.versionId))
      .toEqual([{ productName: "Renamed" }, { productName: "Renamed" }]);

    const cancel = await form(await createApp(), "/admin/products/price-pdf/cancel", { id: String(version.versionId) });
    expect(cancel.status).toBe(303);
    expect(cancel.headers.get("location")).toBe("/admin/import");
    expect(db.prepare("SELECT id FROM price_versions WHERE id = ?").get(version.versionId)).toBeUndefined();
  });
});

describe("FAQ 管理(FR3.1)", () => {
  it("列表与编辑器并列显示并支持分页", async () => {
    for (let index = 1; index <= 9; index += 1) {
      await form(await createApp(), "/admin/faqs", { question: `问题 ${index}`, answer: `答案 ${index}` });
    }

    const firstPage = await (await get("/admin/faqs")).text();
    expect(firstPage).toContain("faq-layout");
    expect(firstPage).toContain("faq-editor-panel");
    expect(firstPage).toContain("faq-actions");
    expect(firstPage).toContain("edit-action");
    expect(firstPage).toContain("delete-action");
    expect(firstPage.indexOf("faq-list-panel")).toBeLessThan(firstPage.indexOf("faq-editor-panel"));
    expect(firstPage).toContain("问题 1");
    expect(firstPage).not.toContain("问题 9");
    expect(firstPage).toContain("下一页");

    const secondPage = await (await get("/admin/faqs?page=2")).text();
    expect(secondPage).toContain("问题 9");

    const editingPage = await (await get("/admin/faqs?edit=1")).text();
    expect(editingPage).toContain('name="question" value="问题 1"');
    expect(editingPage).toContain("取消编辑");
  });

  it("新增与列表", async () => {
    await form(await createApp(), "/admin/faqs", { question: "支持定制吗", answer: "支持,起订 100 件。" });
    expect(listFaqs(db)).toHaveLength(1);
    expect(await (await get("/admin/faqs")).text()).toContain("支持定制吗");
  });

  it("删除", async () => {
    await form(await createApp(), "/admin/faqs", { question: "问", answer: "答" });
    const id = listFaqs(db)[0]!.id;
    await form(await createApp(), "/admin/faqs/delete", { id: String(id) });
    expect(listFaqs(db)).toEqual([]);
  });

  it("编辑已有 FAQ", async () => {
    await form(await createApp(), "/admin/faqs", { question: "旧问题", answer: "旧答案" });
    const id = listFaqs(db)[0]!.id;
    const res = await form(await createApp(), "/admin/faqs", {
      id: String(id),
      question: "新问题",
      answer: "新答案",
    });

    expect(res.status).toBe(302);
    expect(listFaqs(db)).toEqual([{ id, question: "新问题", answer: "新答案" }]);
  });

  it("问或答为空被拒", async () => {
    const res = await form(await createApp(), "/admin/faqs", { question: "", answer: "答" });
    expect(res.status).toBe(400);
    expect(listFaqs(db)).toEqual([]);
  });
});

describe("转人工列表(FR1.4)", () => {
  it("显示待处理工单", async () => {
    createEscalation(db, { waId: "8613800001111", reason: "客户要求批发价" });
    const html = await (await get("/admin/escalations")).text();
    expect(html).toContain("8613800001111");
    expect(html).toContain("客户要求批发价");
  });

  it("标记已处理", async () => {
    const id = createEscalation(db, { waId: "A", reason: "x" });
    await form(await createApp(), "/admin/escalations/handle", { id: String(id) });
    expect(listEscalations(db, "pending")).toEqual([]);
    expect(listEscalations(db, "handled")).toHaveLength(1);
  });
});

describe("设置(FR3.3 可配置)", () => {
  it("修改回复延迟区间与全局策略,热生效", async () => {
    await form(await createApp(), "/admin/settings", {
      delayMinMs: "1000",
      delayMaxMs: "4000",
      replyStrategy: "Prefer one short WhatsApp question per turn.",
      multiTurnStrategy: "Do not re-ask confirmed SKU or quantity.",
    });

    expect(getSetting(db, "delayMinMs")).toBe("1000");
    expect(getSetting(db, "delayMaxMs")).toBe("4000");
    expect(getSetting(db, "replyStrategy")).toBe("Prefer one short WhatsApp question per turn.");
    expect(getSetting(db, "multiTurnStrategy")).toBe("Do not re-ask confirmed SKU or quantity.");
  });

  it("设置页展示全局策略编辑框", async () => {
    const html = await (await get("/admin/settings")).text();
    expect(html).toContain('name="replyStrategy"');
    expect(html).toContain('name="multiTurnStrategy"');
  });

  it("非法延迟区间被拒", async () => {
    const res = await form(await createApp(), "/admin/settings", { delayMinMs: "-5", delayMaxMs: "1000" });
    expect(res.status).toBe(400);
  });

  it("保存设置时通知运行时刷新热配置", async () => {
    let updated = 0;
    const instance = await createAdminApp({ db, password: PASSWORD, onSettingsUpdated: () => updated++ });
    const res = await form(instance, "/admin/settings", { delayMinMs: "1000", delayMaxMs: "4000" });

    expect(res.status).toBe(200);
    expect(updated).toBe(1);
  });
});

describe("导入页(FR5.2 / AC10)", () => {
  it("保留独立 Excel/CSV 产品导入页", async () => {
    const html = await (await get("/admin/products/excel-import")).text();
    expect(html).toContain("Excel/CSV 产品导入");
    expect(html).toContain('action="/admin/products/excel-import"');
    expect(html).toContain('accept=".xlsx,.xls,.csv"');
  });

  it("上传 xlsx 后返回含成功/失败统计的报告页", async () => {
    const XLSX = await import("xlsx");
    const sheet = XLSX.utils.aoa_to_sheet([
      ["产品编码", "产品名称", "数量下限", "数量上限", "单价", "币种", "起订量"],
      ["IMP-001", "导入品", 1, "", 9.9, "CNY", ""],
      ["IMP-002", "", 1, "", 9.9, "CNY", ""],
    ]);
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, sheet, "s");
    const buffer = XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer;

    const body = new FormData();
    body.append("file", new Blob([new Uint8Array(buffer)]), "p.xlsx");

    const res = await (await createApp()).request("/admin/import", {
      method: "POST",
      headers: { authorization: auth },
      body,
    });

    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain("1"); // 成功 1 条
    expect(html).toMatch(/第\s*3\s*行|行\s*3/); // 失败行号
    expect(quoteForProduct(db, "IMP-001", 5)).toMatchObject({ status: "ok" });
  });

  it("PDF 解析失败时留在导入页显示错误,不返回 Internal Server Error", async () => {
    const body = new FormData();
    body.append("file", new Blob([new Uint8Array(Buffer.from("not a pdf"))], { type: "application/pdf" }), "bad.pdf");

    const res = await (await createApp()).request("/admin/import", {
      method: "POST",
      headers: { authorization: auth },
      body,
    });

    const html = await res.text();
    expect(res.status).toBe(400);
    expect(html).toContain("统一资料导入");
    expect(html).not.toContain("Internal Server Error");
  });

  it("导入页同页管理普通资料，并展示真实识别状态、搜索和分页", async () => {
    const reviewId = importKnowledgeDocument(db, { scope: "general", title: "HPLC 待识别报告", content: "图像" });
    saveDocumentAnalysis(db, reviewId, "report-hplc.pdf", analyzeDocument("report-hplc.pdf", "图像"));
    for (let index = 1; index <= 11; index += 1) {
      importKnowledgeDocument(db, { scope: "general", title: `资料 ${index}`, content: `可搜索内容 ${index}` });
    }

    const firstPage = await (await get("/admin/import?q=资料")).text();
    expect(firstPage).toContain('id="import-form"');
    expect(firstPage).toContain('id="import-submit"');
    expect(firstPage).toContain("importSubmit.disabled = true");
    expect(firstPage).not.toContain("window.setTimeout");
    expect(firstPage).toContain("搜索资料");
    expect(firstPage).toContain("资料 11");
    expect(firstPage).not.toContain("资料 1</td>");
    expect(firstPage).toContain("下一页");

    const secondPage = await (await get("/admin/import?q=资料&page=2")).text();
    expect(secondPage).toContain("资料 1</td>");
    const beforeDisable = await (await get("/admin/import?page=2")).text();
    expect(beforeDisable).toContain("需要 OCR");

    const response = await form(await createApp(), "/admin/import/status", { id: String(reviewId), status: "disabled", q: "", page: "1" });
    expect(response.status).toBe(303);
    const afterDisable = await (await get("/admin/import")).text();
    expect(afterDisable).toContain("已停用");
  });

  it("旧数据库会迁移 knowledge_documents scope 约束以支持普通资料", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "ai-assistant-db-")), "old.sqlite");
    const oldDb = new Database(path);
    oldDb.exec(`
      CREATE TABLE knowledge_documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL CHECK (scope IN ('product', 'faq')),
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    oldDb.close();
    const migrated = createDb(path);

    expect(() => importKnowledgeDocument(migrated, { scope: "general", title: "普通资料", content: "普通资料内容" })).not.toThrow();
  });
});
