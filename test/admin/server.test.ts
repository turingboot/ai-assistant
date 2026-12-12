/**
 * T8:管理后台(SPEC FR5.6 / FR4 / AC8)。
 *
 * 最小可用:单密码登录 + 产品/价格/FAQ 增删改查 + 导入 + 转人工列表 + 设置。
 * 核心断言是 AC8:后台改价后**不重启**,下一次报价立刻用新价。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import { createAdminApp } from "../../src/admin/server.js";
import { quoteForProduct, upsertProduct } from "../../src/domain/postgres/products.js";
import { listFaqs } from "../../src/domain/postgres/faqs.js";
import { createEscalation, listEscalations } from "../../src/domain/postgres/escalations.js";
import { getSetting } from "../../src/domain/postgres/settings.js";
import { createPriceVersion, publishPriceVersion } from "../../src/domain/postgres/priceVersions.js";
import { createPriceReviewBatch } from "../../src/domain/postgres/priceReview.js";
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

/**
 * 后台自 `bf0bba6` 起是 React SPA:`/admin/*` 页面路由只回一个 `<div id="root">`
 * 外壳,数据由浏览器再去调 `/admin/api/*`。所以凡是「列表里能看到某条记录」
 * 「分页边界」「审核差异分类」这类断言,契约都在接口上,不在 HTML 里。
 */
async function api(path: string, init: RequestInit = {}) {
  return (await createApp()).request(path, {
    ...init,
    headers: { authorization: auth, "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

async function apiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await api(path, init);
  expect(response.status, `${path} 返回 ${response.status}`).toBeLessThan(400);
  return await response.json() as T;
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

  it("支持自定义后台用户名并拒绝默认 admin 用户名", async () => {
    const username = "ops_7f3d19c2";
    const instance = await createAdminApp({ db, username, password: PASSWORD });
    const valid = `Basic ${Buffer.from(`${username}:${PASSWORD}`).toString("base64")}`;
    const defaultAdmin = `Basic ${Buffer.from(`admin:${PASSWORD}`).toString("base64")}`;

    expect((await instance.request("/admin/products", { headers: { authorization: valid } })).status).toBe(200);
    expect((await instance.request("/admin/products", { headers: { authorization: defaultAdmin } })).status).toBe(401);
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
    expect(await quoteForProduct(db, "SKU-001", 150)).toMatchObject({ status: "ok", unitPriceMinor: 900 });
  });

  it("产品列表接口返回已有产品及其价格规则", async () => {
    await upsertProduct(db, {
      code: "SKU-X",
      name: "列表测试品",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 500, currency: "CNY", moq: null }],
    });

    const body = await apiJson<{ products: Array<{ code: string; name: string; priceRules: unknown[] }>; total: number }>("/admin/api/products");
    expect(body.total).toBe(1);
    expect(body.products).toEqual([
      expect.objectContaining({ code: "SKU-X", name: "列表测试品", priceRules: [expect.objectContaining({ unitPriceMinor: 500 })] }),
    ]);
  });

  it("产品 REST 接口支持分页、筛选、详情与局部更新", async () => {
    for (let index = 1; index <= 11; index += 1) {
      await upsertProduct(db, {
        code: `PAGE-${String(index).padStart(2, "0")}`,
        name: `分页产品 ${index}`,
        priceRules: index % 2 === 0 ? [{ minQty: 1, maxQty: null, unitPriceMinor: index * 100, currency: "CNY", moq: null }] : [],
      });
    }

    const first = await apiJson<{ products: Array<{ code: string }>; total: number; pageCount: number }>("/admin/api/products?pageSize=10&status=configured&sort=code&order=asc");
    expect(first.total).toBe(5);
    expect(first.pageCount).toBe(1);
    expect(first.products.map((product) => product.code)).toEqual(["PAGE-02", "PAGE-04", "PAGE-06", "PAGE-08", "PAGE-10"]);

    const updated = await api("/admin/api/products/PAGE-02", {
      method: "PATCH",
      body: JSON.stringify({ name: "更新后的产品" }),
    });
    expect(updated.status).toBe(200);
    expect(await apiJson<{ product: { name: string; priceRules: unknown[] } }>("/admin/api/products/PAGE-02"))
      .toMatchObject({ product: { name: "更新后的产品", priceRules: [expect.anything()] } });
  });

  it("same-name products remain separate on the current page and share edited descriptions", async () => {
    await upsertProduct(db, { code: "SAME-1", name: "Same product", description: "Old description", priceRules: [] });
    await upsertProduct(db, { code: "SAME-2", name: "Same product", description: "Old description", priceRules: [] });

    // 同名不合并:两个货号各占一行(合并显示是旧 HTML 后台的做法)
    const listed = await apiJson<{ products: Array<{ code: string; name: string }> }>("/admin/api/products");
    expect(listed.products.filter((product) => product.name === "Same product").map((product) => product.code))
      .toEqual(["SAME-1", "SAME-2"]);

    const response = await api("/admin/api/products", {
      method: "POST",
      body: JSON.stringify({ code: "SAME-1", name: "Same product", description: "New description", rules: "" }),
    });
    expect(response.status).toBe(201);
    expect((await db.query("SELECT description FROM products WHERE code = $1", ["SAME-1"])).rows[0]).toMatchObject({ description: "New description" });
    expect((await db.query("SELECT description FROM products WHERE code = $1", ["SAME-2"])).rows[0]).toMatchObject({ description: "New description" });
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
    await upsertProduct(db, {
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
    expect(await quoteForProduct(db, "SKU-BAD", 10)).toMatchObject({ status: "product_not_found" });
  });

  it("删除产品", async () => {
    await upsertProduct(db, { code: "SKU-DEL", name: "待删除", priceRules: [] });
    await form(await createApp(), "/admin/products/delete", { code: "SKU-DEL" });
    expect(await quoteForProduct(db, "SKU-DEL", 1)).toMatchObject({ status: "product_not_found" });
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
    expect(await quoteForProduct(db, "SKU-001", 10)).toMatchObject({ unitPriceMinor: 1200 });

    // 同一个进程、同一个 app 实例,不做任何缓存失效操作
    await form(instance, "/admin/products", {
      code: "SKU-001",
      name: "马克杯",
      rules: "1||7.77|CNY|",
    });
    expect(await quoteForProduct(db, "SKU-001", 10)).toMatchObject({ unitPriceMinor: 777 });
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
    const first = await createPriceVersion(db, { filename: "base.pdf", storagePath: "base.pdf", sha256: "base", fileSize: 1 }, "native", [priceItem("UNCHANGED", 1000), priceItem("CONFLICT", 2000)], "test");
    await publishPriceVersion(db, first.versionId);
    const second = await createPriceVersion(db, { filename: "next.pdf", storagePath: "next.pdf", sha256: "next", fileSize: 1 }, "native", [priceItem("UNCHANGED", 1000), priceItem("CONFLICT", 2500), priceItem("NEW", 3000)], "test");

    // 「是否弹二次确认」是前端按 diffs 里有没有 conflict 决定的,这里守的是
    // 分类本身:改价算 conflict、新 SKU 算 new、没变的不该被当成需要确认的项。
    const body = await apiJson<{ diffs: Array<{ sku: string; kind: string }> }>(`/admin/api/price-pdf/${second.versionId}`);
    const byKind = new Map(body.diffs.map((diff) => [diff.sku, diff.kind]));
    expect(byKind.get("CONFLICT")).toBe("conflict");
    expect(byKind.get("NEW")).toBe("new");
    expect(byKind.get("UNCHANGED")).not.toBe("conflict");
  });

  it("只有新 SKU 时直接按首次识别流程发布,不显示二次确认弹窗", async () => {
    const version = await createPriceVersion(db, { filename: "new.pdf", storagePath: "new.pdf", sha256: "new", fileSize: 1 }, "native", [priceItem("NEW-ONLY", 3000)], "test");

    // 全是新 SKU ⇒ diffs 里没有 conflict ⇒ 前端无需二次确认
    const body = await apiJson<{ rows: Array<{ sku: string }>; diffs: Array<{ sku: string; kind: string }> }>(`/admin/api/price-pdf/${version.versionId}`);
    expect(body.rows.map((row) => row.sku)).toContain("NEW-ONLY");
    expect(body.diffs.every((diff) => diff.kind !== "conflict")).toBe(true);
  });

  it("PDF 明细和普通价格审核候选都在数据库分页", async () => {
    const items = Array.from({ length: 11 }, (_, index) => priceItem(`PAGE-${String(index + 1).padStart(2, "0")}`, 1000 + index));
    const version = await createPriceVersion(db, { filename: "paged.pdf", storagePath: "paged.pdf", sha256: "paged", fileSize: 1 }, "native", items, "test");
    const pdfPage = await apiJson<{ rows: Array<{ sku: string }>; total: number; pageCount: number }>(`/admin/api/price-pdf/${version.versionId}?page=2&pageSize=10&sort=sku&order=asc`);
    expect(pdfPage.total).toBe(11);
    expect(pdfPage.pageCount).toBe(2);
    expect(pdfPage.rows.map((row) => row.sku)).toEqual(["PAGE-11"]);

    const batchId = await createPriceReviewBatch(db, "paged.csv", items.map((item) => ({
      productCode: item.sku,
      productName: item.productName,
      specification: item.specification,
      minQty: 1,
      maxQty: null,
      unitPriceMinor: item.priceUsdMinor,
      currency: "USD",
      moq: null,
    })));
    const reviewPage = await apiJson<{ batch: { candidates: Array<{ productCode: string }>; createdAt: number; documentId: number | null }; total: number; pageCount: number }>(`/admin/api/price-review/${batchId}?page=2&pageSize=10`);
    expect(reviewPage.total).toBe(11);
    expect(reviewPage.pageCount).toBe(2);
    expect(reviewPage.batch.candidates).toHaveLength(1);
    expect(reviewPage.batch.createdAt).toBeTypeOf("number");
    expect(reviewPage.batch.documentId).toBeNull();
  });

  it("审核页取消返回统一资料导入,同名合并且改名同步同名行", async () => {
    const version = await createPriceVersion(db, { filename: "same-name.pdf", storagePath: "same-name.pdf", sha256: "same-name", fileSize: 1 }, "native", [
      { ...priceItem("SAME-1", 1000), productName: "Same name" },
      { ...priceItem("SAME-2", 1100), productName: "Same name" },
    ], "test");

    const firstId = ((await db.query("SELECT id FROM price_version_items WHERE price_version_id = $1 ORDER BY id LIMIT 1", [version.versionId])).rows[0] as { id: number }).id;

    // 改一行的产品名,同名的另一行必须跟着改 —— 否则发布后目录里会出现两个
    // 本该同名的产品各叫各的。
    const response = await api(`/admin/api/price-pdf/${version.versionId}/items/${firstId}`, {
      method: "PATCH",
      body: JSON.stringify({ sku: "SAME-1", productName: "Renamed", specification: "1 pack", priceUsd: "10.00", price20: "", price50: "", report: "" }),
    });
    expect(response.status).toBeLessThan(400);
    // PG 会把不加引号的别名折叠成小写,这里必须显式加引号才拿得到 productName
    expect((await db.query(`SELECT product_name AS "productName" FROM price_version_items WHERE price_version_id = $1 ORDER BY id`, [version.versionId])).rows)
      .toEqual([{ productName: "Renamed" }, { productName: "Renamed" }]);

    const cancel = await api(`/admin/api/price-pdf/${version.versionId}/cancel`, { method: "POST" });
    expect(cancel.status).toBeLessThan(400);
    expect((await db.query("SELECT id FROM price_versions WHERE id = $1", [version.versionId])).rows[0]).toBeUndefined();
  });
});

describe("FAQ 管理(FR3.1)", () => {
  it("列表接口分页,超出一页的记录落到第二页", async () => {
    // 先问一次页大小,再按它造数据 —— 免得把 ADMIN_PAGE_SIZE 的具体数字焊死在用例里
    const { pageSize } = await apiJson<{ pageSize: number }>("/admin/api/faqs");
    const count = pageSize + 1;
    for (let index = 1; index <= count; index += 1) {
      await form(await createApp(), "/admin/faqs", { question: `问题 ${index}`, answer: `答案 ${index}` });
    }

    const firstPage = await apiJson<{ faqs: Array<{ question: string }>; total: number; page: number }>("/admin/api/faqs");
    expect(firstPage.total).toBe(count);
    expect(firstPage.page).toBe(1);
    expect(firstPage.faqs).toHaveLength(pageSize);

    const secondPage = await apiJson<{ faqs: Array<{ question: string }> }>("/admin/api/faqs?page=2");
    expect(secondPage.faqs).toHaveLength(1);
    // 两页合起来不重不漏
    const all = [...firstPage.faqs, ...secondPage.faqs].map((faq) => faq.question);
    expect(new Set(all).size).toBe(count);
  });

  it("新增后可从列表接口查到", async () => {
    const created = await api("/admin/api/faqs", {
      method: "POST",
      body: JSON.stringify({ question: "支持定制吗", answer: "支持,起订 100 件。" }),
    });
    expect(created.status).toBe(201);

    expect(await listFaqs(db)).toHaveLength(1);
    const body = await apiJson<{ faqs: Array<{ question: string; answer: string }> }>("/admin/api/faqs");
    expect(body.faqs).toEqual([expect.objectContaining({ question: "支持定制吗", answer: "支持,起订 100 件。" })]);
  });

  it("FAQ 详情和 PATCH 更新接口配套", async () => {
    const created = await apiJson<{ faqId: number }>("/admin/api/faqs", {
      method: "POST",
      body: JSON.stringify({ question: "旧问题", answer: "旧答案", productCode: "SKU-1" }),
    });
    expect(await apiJson<{ faq: { question: string } }>(`/admin/api/faqs/${created.faqId}`))
      .toMatchObject({ faq: { question: "旧问题" } });
    const updated = await api(`/admin/api/faqs/${created.faqId}`, { method: "PATCH", body: JSON.stringify({ answer: "新答案" }) });
    expect(updated.status).toBe(200);
    expect(await apiJson<{ faq: { answer: string; productCode: string } }>(`/admin/api/faqs/${created.faqId}`))
      .toMatchObject({ faq: { answer: "新答案", productCode: "SKU-1" } });
  });

  it("删除", async () => {
    await form(await createApp(), "/admin/faqs", { question: "问", answer: "答" });
    const id = (await listFaqs(db))[0]!.id;
    await form(await createApp(), "/admin/faqs/delete", { id: String(id) });
    expect(await listFaqs(db)).toEqual([]);
  });

  it("编辑已有 FAQ", async () => {
    await form(await createApp(), "/admin/faqs", { question: "旧问题", answer: "旧答案" });
    const id = (await listFaqs(db))[0]!.id;
    const res = await form(await createApp(), "/admin/faqs", {
      id: String(id),
      question: "新问题",
      answer: "新答案",
    });

    expect(res.status).toBe(302);
    // listFaqs 现在还带 status / productCode(PG 版比 SQLite 版多返回两列),
    // 这里只钉「就地更新、没有多出一条」这件事。
    const faqs = await listFaqs(db);
    expect(faqs).toHaveLength(1);
    expect(faqs[0]).toMatchObject({ id, question: "新问题", answer: "新答案" });
  });

  it("问或答为空被拒", async () => {
    const res = await form(await createApp(), "/admin/faqs", { question: "", answer: "答" });
    expect(res.status).toBe(400);
    expect(await listFaqs(db)).toEqual([]);
  });
});

describe("转人工列表(FR1.4)", () => {
  it("待处理工单从接口返回,带客户号与原因", async () => {
    await createEscalation(db, { waId: "8613800001111", reason: "客户要求批发价" });
    const body = await apiJson<{ escalations: Array<{ waId: string; reason: string; status: string }> }>("/admin/api/escalations");
    expect(body.escalations).toEqual([
      expect.objectContaining({ waId: "8613800001111", reason: "客户要求批发价", status: "pending" }),
    ]);
  });

  it("标记已处理", async () => {
    // PG 版 createEscalation 返回 void(SQLite 版返回自增 id),所以从列表里取。
    await createEscalation(db, { waId: "A", reason: "x" });
    const id = (await listEscalations(db, "pending"))[0]!.id;
    await form(await createApp(), "/admin/escalations/handle", { id: String(id) });
    expect(await listEscalations(db, "pending")).toEqual([]);
    expect(await listEscalations(db, "handled")).toHaveLength(1);
  });

  it("默认按最长等待优先分页，并支持重新打开", async () => {
    for (let index = 1; index <= 11; index += 1) await createEscalation(db, { waId: `USER-${index}`, reason: `原因 ${index}` });
    const first = await apiJson<{ escalations: Array<{ id: number; waId: string }>; total: number; pageCount: number }>("/admin/api/escalations?status=pending&pageSize=10&sort=createdAt&order=asc");
    expect(first.total).toBe(11);
    expect(first.pageCount).toBe(2);
    expect(first.escalations[0]?.waId).toBe("USER-1");
    const id = first.escalations[0]!.id;
    await api(`/admin/api/escalations/${id}`, { method: "PATCH", body: JSON.stringify({ status: "handled" }) });
    await api(`/admin/api/escalations/${id}`, { method: "PATCH", body: JSON.stringify({ status: "pending" }) });
    expect(await apiJson<{ escalation: { status: string } }>(`/admin/api/escalations/${id}`))
      .toMatchObject({ escalation: { status: "pending" } });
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

    expect(await getSetting(db, "delayMinMs")).toBe("1000");
    expect(await getSetting(db, "delayMaxMs")).toBe("4000");
    expect(await getSetting(db, "replyStrategy")).toBe("Prefer one short WhatsApp question per turn.");
    expect(await getSetting(db, "multiTurnStrategy")).toBe("Do not re-ask confirmed SKU or quantity.");
  });

  it("设置接口暴露两条全局策略,可读可写", async () => {
    expect(await apiJson<Record<string, unknown>>("/admin/api/settings")).toMatchObject({
      replyStrategy: expect.anything(),
      multiTurnStrategy: expect.anything(),
    });

    const updated = await apiJson<Record<string, unknown>>("/admin/api/settings", {
      method: "PUT",
      body: JSON.stringify({ replyStrategy: "One question per turn.", multiTurnStrategy: "Do not re-ask confirmed SKU." }),
    });
    expect(updated).toMatchObject({
      replyStrategy: "One question per turn.",
      multiTurnStrategy: "Do not re-ask confirmed SKU.",
    });
  });

  it("非法延迟区间被拒", async () => {
    const res = await form(await createApp(), "/admin/settings", { delayMinMs: "-5", delayMaxMs: "1000" });
    expect(res.status).toBe(400);
  });

  it("保存设置时通知运行时刷新热配置", async () => {
    let updated = 0;
    const instance = await createAdminApp({ db, password: PASSWORD, onSettingsUpdated: () => { updated++; } });
    const res = await form(instance, "/admin/settings", { delayMinMs: "1000", delayMaxMs: "4000" });

    expect(res.status).toBe(200);
    expect(updated).toBe(1);
  });

  it.each(["form", "api"])("%s 保存设置时等待热配置生效并处理异步失败", async (route) => {
    const instance = await createAdminApp({
      db, password: PASSWORD,
      onSettingsUpdated: async () => {
        await getSetting(db, "shopName");
        throw new Error("refresh failed");
      },
    });
    instance.onError((error, c) => c.text(error.message, 500));
    const fields = { shopName: "Updated shop" };
    const res = route === "form"
      ? await form(instance, "/admin/settings", fields)
      : await instance.request("/admin/api/settings", {
          method: "PUT",
          headers: { authorization: auth, "content-type": "application/json" },
          body: JSON.stringify(fields),
        });
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("refresh failed");
  });
});

describe("导入页(FR5.2 / AC10)", () => {
  it("旧的独立 Excel/CSV 导入入口仍可用,重定向到统一资料导入", async () => {
    // 独立页已并入 /admin/import。保留旧入口是为了不让存量书签和外链失效,
    // 所以这里守的是「旧地址仍然把人带到正确的地方」,不是页面长什么样。
    const page = await get("/admin/products/excel-import");
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe("/admin/import");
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
    expect(await quoteForProduct(db, "IMP-001", 5)).toMatchObject({ status: "ok" });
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
    const reviewId = await importKnowledgeDocument(db, { scope: "general", title: "HPLC 待识别报告", content: "图像" });
    await saveDocumentAnalysis(db, reviewId, "report-hplc.pdf", analyzeDocument("report-hplc.pdf", "图像"));
    for (let index = 1; index <= 11; index += 1) {
      await importKnowledgeDocument(db, { scope: "general", title: `资料 ${index}`, content: `可搜索内容 ${index}` });
    }

    // 搜索与分页都在服务端，列表不再返回大段正文。
    const searched = await apiJson<{ documents: Array<{ title: string; content?: string }>; total: number; pageCount: number }>("/admin/api/imports?q=资料&pageSize=10");
    const titles = searched.documents.map((document) => document.title);
    expect(titles).not.toContain("HPLC 待识别报告");
    expect(searched.total).toBe(11);
    expect(searched.pageCount).toBe(2);
    expect(searched.documents).toHaveLength(10);
    expect(searched.documents.every((document) => document.content === undefined)).toBe(true);
    const second = await apiJson<{ documents: Array<{ title: string }> }>("/admin/api/imports?q=资料&page=2&pageSize=10");
    const pagedTitles = [...titles, ...second.documents.map((document) => document.title)];
    expect(new Set(pagedTitles)).toEqual(new Set(Array.from({ length: 11 }, (_, index) => `资料 ${index + 1}`)));

    // 识别状态必须是真实的解析结果,不能是前端猜的
    const all = await apiJson<{ documents: Array<{ id: number; title: string; status: string; analysis: { extractionStatus: string } | null }> }>("/admin/api/imports");
    const review = all.documents.find((document) => document.id === reviewId);
    expect(review?.analysis?.extractionStatus).toBe("needs_review");

    const disable = await api(`/admin/api/imports/${reviewId}`, { method: "PATCH", body: JSON.stringify({ status: "disabled", title: "HPLC 人工复核报告" }) });
    expect(disable.status).toBeLessThan(400);
    const detail = await apiJson<{ document: { id: number; title: string; status: string; content: string } }>(`/admin/api/imports/${reviewId}`);
    expect(detail.document).toMatchObject({ id: reviewId, title: "HPLC 人工复核报告", status: "disabled", content: "图像" });
  });

  // 这里原有一个「旧 SQLite 库迁移 knowledge_documents scope 约束」的用例。
  // SQLite 后端已随 PostgreSQL 迁移整体移除(db/migrations/*.sql 是唯一的 schema
  // 来源),那条升级路径不复存在,用例无从移植,故删除而非改写。
});
