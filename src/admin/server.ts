/**
 * 管理后台(SPEC FR5.6 / FR4 / AC8 / AC10)。
 *
 * 范围严格按 SPEC A4「最小可用」:CRUD + 表格导入 + 转人工列表 + 设置。
 * 不做多角色权限、审批流、数据报表(那些在 §4.2 范围外)。
 *
 * FR4 即时生效:所有写入直接落库,读取方每次查库,没有缓存层要失效。
 */
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { serveStatic } from "@hono/node-server/serve-static";
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { Database, SqlClient } from "../db/database.js";
import { formatMinor, type PriceRule } from "../domain/quote.js";
import { listAttributeDefs } from "../domain/postgres/attributes.js";
import { retrievalStats } from "../domain/retrievalMetrics.js";
import {
  countProducts,
  getPriceRules,
  getProductByCode,
  listProducts,
  syncProductDescriptionByName,
  upsertProduct,
} from "../domain/postgres/products.js";
import { countFaqs, deleteFaq, indexFaq, listFaqs, listFaqsWithStatus, setFaqStatus, upsertFaq } from "../domain/postgres/faqs.js";
import {
  importKnowledgeDocument,
  backfillKnowledgeDocumentTags,
  deleteKnowledgeDocument,
  listKnowledgeDocuments,
  setKnowledgeDocumentStatus,
  enqueueDocumentIndex,
  listIndexQueue,
  clearIndexQueueEntry,
  type KnowledgeScope,
  type IndexQueueEntry,
} from "../domain/postgres/knowledge.js";
import type { AsyncSemanticIndex } from "../domain/postgres/semanticIndex.js";
import { listEscalations, markEscalationHandled } from "../domain/postgres/escalations.js";
import { clearConversationHistory, CONTEXT_MESSAGE_LIMIT_MIN, CONTEXT_MESSAGE_LIMIT_MAX } from "../domain/postgres/conversations.js";
import { getAllSettings, setSetting, type SettingKey } from "../domain/postgres/settings.js";
import { importProductRows, parseWorkbook } from "./import.js";
import { extractDocumentText, extractKnowledgeDocumentText, extractPdfLinks, extractPricesFromRows, extractPricesFromText, isExplicitPriceTable, type KnowledgeSourceType } from "./documentImport.js";
import { deleteDocumentLink, listDocumentLinksForReview, saveDocumentLinks, updateDocumentLink } from "../domain/postgres/documentLinks.js";
import { applyPriceReviewBatch, createPriceReviewBatch, getPriceReviewBatch, updatePriceReviewCandidate, deletePriceReviewCandidate } from "../domain/postgres/priceReview.js";
import type { ExtractedPrice } from "../domain/priceReview.js";
import { analyzeDocument, backfillDocumentAnalyses, confirmDocumentFacts, getDocumentAnalysis, listDocumentFactsForReview, saveDocumentAnalysis } from "../domain/postgres/documentFacts.js";
import { errorBox, escapeHtml, layout, okBox } from "./views.js";
import { createChatRoutes, type ChatBackend } from "./chat.js";
import { discardPricePdfDraft, importPricePdf, reparseStoredPricePdf } from "./pricePdfImport.js";
import { formatPriceValidationIssue, getPriceVersionDiff, getPriceVersionValidationIssues, normalizePriceVersionSku, publishPriceVersion, refreshPriceVersionValidation } from "../domain/postgres/priceVersions.js";

/**
 * 后台列表每页行数。表格区高度锁在一屏内(admin-ui 的 .table-workspace),
 * 页大小与之配套:前端读响应里的 pageSize,改这里即可,不用同步改两处。
 */
const ADMIN_PAGE_SIZE = 10;

export interface AdminOptions {
  db: Database;
  password: string;
  username?: string;
  /** 调试对话后端;不传则不挂载 /admin/chat */
  chat?: ChatBackend;
  /** 显示在调试页上的模型标识 */
  modelLabel?: string;
  onSettingsUpdated?(): void;
  /** Clear one customer's cached agent after its durable message history is removed. */
  onConversationReset?(waId: string): void | Promise<void>;
  /** Catalog writes must invalidate conversational context, not just source-code hot reload. */
  onCatalogChanged?(changedCodes?: readonly string[]): void | Promise<void>;
  /** Knowledge changes are read from the database per lookup, so customer sessions stay intact. */
  onKnowledgeChanged?(): void;
  knowledgeIndex?: {
    semanticIndex: AsyncSemanticIndex;
    indexDocument(documentId: number): Promise<void>;
    queue: {
      list(): Promise<Map<number, IndexQueueEntry>>;
      enqueue(documentId: number, error?: string): Promise<void>;
      clear(documentId: number): Promise<void>;
    };
  };
  faqIndex?: { provider: import("../domain/embeddings.js").EmbeddingProvider; semanticIndex: AsyncSemanticIndex };
}

const MAX_KNOWLEDGE_UPLOAD_BYTES = 25 * 1024 * 1024;

/** 价格规则的文本格式:每行 `下限|上限|单价元|币种|起订量`,上限留空= 不封顶 */
function parseRulesText(text: string): { ok: true; rules: PriceRule[] } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const rules: PriceRule[] = [];

  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  lines.forEach((line, index) => {
    const parts = line.split("|").map((p) => p.trim());
    const [minRaw, maxRaw, priceRaw, currencyRaw, moqRaw] = parts;
    const label = `第 ${index + 1} 行(${line})`;

    const minQty = Number(minRaw);
    if (!Number.isInteger(minQty) || minQty <= 0) {
      errors.push(`${label}:数量下限必须是正整数`);
      return;
    }
    const maxQty = maxRaw ? Number(maxRaw) : null;
    if (maxQty !== null && (!Number.isInteger(maxQty) || maxQty <= 0)) {
      errors.push(`${label}:数量上限必须是正整数或留空`);
      return;
    }
    const price = Number(priceRaw);
    if (!Number.isFinite(price) || price < 0) {
      errors.push(`${label}:单价必须是非负数字`);
      return;
    }
    const moq = moqRaw ? Number(moqRaw) : null;
    if (moq !== null && (!Number.isInteger(moq) || moq <= 0)) {
      errors.push(`${label}:起订量必须是正整数或留空`);
      return;
    }

    rules.push({
      minQty,
      maxQty,
      unitPriceMinor: Math.round(price * 100),
      currency: currencyRaw || "CNY",
      moq,
    });
  });

  return errors.length > 0 ? { ok: false, errors } : { ok: true, rules };
}

function rulesToText(rules: PriceRule[]): string {
  return rules
    .map((r) => `${r.minQty}|${r.maxQty ?? ""}|${formatMinor(r.unitPriceMinor)}|${r.currency}|${r.moq ?? ""}`)
    .join("\n");
}

function multilineHtml(value: unknown): string {
  return escapeHtml(value).replace(/\r\n?|\n/gu, "<br>");
}

export async function createAdminApp(options: AdminOptions): Promise<Hono> {
  const { db, password, username = "admin", chat, modelLabel = "未配置", onSettingsUpdated, onCatalogChanged } = options;
  await backfillDocumentAnalyses(db);
  await backfillKnowledgeDocumentTags(db);
  const app = new Hono();
  const sessions = new Set<string>();

  const credentialsMatch = (candidateUsername: string, candidatePassword: string): boolean => {
    const expected = Buffer.from(`${username}:${password}`);
    const candidate = Buffer.from(`${candidateUsername}:${candidatePassword}`);
    return expected.length === candidate.length && timingSafeEqual(expected, candidate);
  };

  app.use("/admin/*", async (c, next) => {
    if (c.req.path === "/admin/login" || c.req.path.startsWith("/admin/ui/assets/")) return next();
    const session = getCookie(c, "admin_session");
    if (session && sessions.has(session)) return next();

    const authorization = c.req.header("authorization");
    if (authorization?.startsWith("Basic ")) {
      try {
        const [candidateUsername, candidatePassword] = Buffer.from(authorization.slice(6), "base64").toString().split(":", 2);
        if (credentialsMatch(candidateUsername ?? "", candidatePassword ?? "")) return next();
      } catch {
        // Invalid base64 falls through to the normal unauthorized response.
      }
    }

    if (c.req.header("accept")?.includes("text/html")) return c.redirect("/admin/login", 302);
    return c.text("Unauthorized", 401);
  });

  const reactAdminPage = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>客服运营后台</title><link rel="stylesheet" href="/admin/ui/assets/index.css"><script type="module" src="/admin/ui/assets/main.js"></script></head><body><div id="root"></div></body></html>`;
  const renderReactAdmin = (c: { html(value: string): Response | Promise<Response> }) => c.html(reactAdminPage);
  app.get("/admin/login", (c) => renderReactAdmin(c));
  app.post("/admin/login", async (c) => {
    const body = await c.req.parseBody();
    if (!credentialsMatch(String(body.username ?? ""), String(body.password ?? ""))) {
      return c.redirect("/admin/login?error=invalid", 303);
    }
    const session = randomUUID();
    sessions.add(session);
    setCookie(c, "admin_session", session, {
      httpOnly: true,
      maxAge: 8 * 60 * 60,
      path: "/admin",
      sameSite: "Lax",
      secure: new URL(c.req.url).protocol === "https:",
    });
    return c.redirect(chat ? "/admin/ui" : "/admin/products", 303);
  });
  app.post("/admin/logout", (c) => {
    const session = getCookie(c, "admin_session");
    if (session) sessions.delete(session);
    deleteCookie(c, "admin_session", { path: "/admin" });
    return c.redirect("/admin/login", 303);
  });

  // 方便直接输域名进来:/ 与 /admin 都落到产品页
  app.get("/", (c) => c.redirect(chat ? "/admin/ui" : "/admin/products", 302));
  app.get("/admin", (c) => c.redirect(chat ? "/admin/ui" : "/admin/products", 302));

  // The React admin is built from project-owned shadcn-compatible components.
  // Legacy server-rendered routes remain available while their workflows move over.
  app.use(
    "/admin/ui/assets/*",
    serveStatic({
      root: "./public",
      rewriteRequestPath: (path) => path.replace(/^\/admin\/ui/, "/admin-ui"),
    }),
  );
  app.get("/admin/ui", (c) => chat ? renderReactAdmin(c) : c.redirect("/admin/products", 302));
  app.get("/admin/products", (c) => renderReactAdmin(c));
  app.get("/admin/import", (c) => renderReactAdmin(c));
  app.get("/admin/products/price-review", (c) => renderReactAdmin(c));
  app.get("/admin/products/price-review/by-document", (c) => renderReactAdmin(c));
  app.get("/admin/products/price-pdf", (c) => renderReactAdmin(c));
  app.get("/admin/products/price-pdf/review", (c) => renderReactAdmin(c));
  app.get("/admin/faqs", (c) => renderReactAdmin(c));
  app.get("/admin/escalations", (c) => renderReactAdmin(c));
  app.get("/admin/settings", (c) => renderReactAdmin(c));

  app.get("/admin/api/products", async (c) => {
    const query = c.req.query("q") ?? "";
    const page = Math.max(1, Number(c.req.query("page") ?? "1") || 1);
    const pageSize = ADMIN_PAGE_SIZE;
    const total = await countProducts(db, query);
    const products = await Promise.all((await listProducts(db, { query, limit: pageSize, offset: (page - 1) * pageSize }))
      .map(async (product) => ({ ...product, priceRules: await getPriceRules(db, product.id) })));
    return c.json({ products, total, page, pageSize });
  });

  app.post("/admin/api/products", async (c) => {
    const body = await c.req.json<{ code?: unknown; name?: unknown; description?: unknown; spec?: unknown; imageUrl?: unknown; testReportUrl?: unknown; attrs?: unknown; rules?: unknown }>();
    const parsed = parseRulesText(String(body.rules ?? ""));
    if (!parsed.ok) return c.json({ errors: parsed.errors }, 400);
    const name = String(body.name ?? "").trim();
    // 只收已配置的维度,且值一律按字符串存 —— 前端传了别的键就丢掉,免得
    // attrs 变成什么都能塞的杂物袋。
    const specKeys = new Set((await listAttributeDefs(db, "spec")).map((def) => def.key));
    const attrs: Record<string, string> = {};
    for (const [key, value] of Object.entries((body.attrs ?? {}) as Record<string, unknown>)) {
      if (!specKeys.has(key)) continue;
      const text = String(value ?? "").trim();
      if (text) attrs[key] = text;
    }
    const result = await upsertProduct(db, { code: String(body.code ?? ""), name, description: String(body.description ?? "") || null, spec: String(body.spec ?? "") || null, imageUrl: String(body.imageUrl ?? "") || null, testReportUrl: String(body.testReportUrl ?? "") || null, attrs, priceRules: parsed.rules });
    if (!result.ok) return c.json({ errors: result.errors }, 400);
    await syncProductDescriptionByName(db, name, String(body.description ?? "") || null);
    const changedCodes = (await listProducts(db, { query: name })).filter((product) => product.name === name).map((product) => product.code);
    await onCatalogChanged?.(changedCodes);
    return c.json({ productId: result.productId }, 201);
  });

  app.delete("/admin/api/products/:code", async (c) => {
    const product = await getProductByCode(db, c.req.param("code"));
    if (product) {
      await db.query("DELETE FROM products WHERE id = $1", [product.id]);
      await onCatalogChanged?.();
    }
    return c.body(null, 204);
  });

  app.get("/admin/api/faqs", async (c) => {
    const query = c.req.query("q") ?? "";
    const page = Math.max(1, Number(c.req.query("page") ?? "1") || 1);
    const pageSize = ADMIN_PAGE_SIZE;
    return c.json({ faqs: await listFaqsWithStatus(db, { query, limit: pageSize, offset: (page - 1) * pageSize }), total: await countFaqs(db, query), page, pageSize });
  });

  app.post("/admin/api/faqs", async (c) => {
    const body = await c.req.json<{ id?: unknown; question?: unknown; answer?: unknown; productCode?: unknown }>();
    const question = String(body.question ?? "").trim();
    const answer = String(body.answer ?? "").trim();
    if (!question || !answer) return c.json({ error: "问题与答案不能为空" }, 400);
    const rawId = body.id === undefined ? "" : String(body.id);
    const id = rawId ? Number(rawId) : undefined;
    if (id !== undefined && (!Number.isInteger(id) || id <= 0)) return c.json({ error: "FAQ ID 无效" }, 400);
    const faqId = await upsertFaq(db, { ...(id === undefined ? {} : { id }), question, answer, productCode: String(body.productCode ?? "") || null });
    if (options.faqIndex) await indexFaq(db, faqId, options.faqIndex.provider, options.faqIndex.semanticIndex);
    options.onKnowledgeChanged?.();
    return c.json({ faqId }, id === undefined ? 201 : 200);
  });

  app.patch("/admin/api/faqs/:id/status", async (c) => {
    const id = Number(c.req.param("id"));
    const body = await c.req.json<{ status?: unknown }>();
    const status = body.status === "disabled" ? "disabled" : "active";
    await setFaqStatus(db, id, status);
    if (options.faqIndex) await indexFaq(db, id, options.faqIndex.provider, options.faqIndex.semanticIndex);
    options.onKnowledgeChanged?.();
    return c.json({ id, status });
  });

  app.delete("/admin/api/faqs/:id", async (c) => {
    const id = Number(c.req.param("id"));
    await deleteFaq(db, id);
    await options.faqIndex?.semanticIndex.removeFaq(id);
    options.onKnowledgeChanged?.();
    return c.body(null, 204);
  });

  app.get("/admin/api/escalations", async (c) => c.json({ escalations: await listEscalations(db) }));
  app.patch("/admin/api/escalations/:id", async (c) => {
    const id = Number(c.req.param("id"));
    await markEscalationHandled(db, id);
    return c.json({ id, status: "handled" });
  });

  // 检索可观测性:进程内滚动窗口,重启即清零 —— 要历史请接日志
  app.get("/admin/api/metrics/retrieval", (c) => c.json(retrievalStats()));

  app.get("/admin/api/settings", async (c) => c.json(await getAllSettings(db)));
  app.put("/admin/api/settings", async (c) => {
    const body = await c.req.json<Partial<Record<SettingKey, unknown>>>();
    const numeric: SettingKey[] = ["delayMinMs", "delayMaxMs", "debounceMs"];
    for (const key of numeric) {
      if (body[key] === undefined) continue;
      const value = Number(body[key]);
      if (!Number.isFinite(value) || value < 0) return c.json({ error: `${key} 必须是非负数` }, 400);
    }
    const keys: SettingKey[] = ["shopName", "delayMinMs", "delayMaxMs", "debounceMs", "replyStrategy", "multiTurnStrategy"];
    for (const key of keys) if (body[key] !== undefined) await setSetting(db, key, String(body[key]));
    onSettingsUpdated?.();
    return c.json(await getAllSettings(db));
  });

  app.post("/admin/api/conversations/:waId/reset", async (c) => {
    const waId = c.req.param("waId").replace(/[+\s()-]/gu, "");
    if (!/^\d{6,20}$/u.test(waId)) return c.json({ error: "请输入有效的 WhatsApp 手机号" }, 400);
    const deletedMessages = await clearConversationHistory(db, waId);
    await options.onConversationReset?.(waId);
    return c.json({ waId, deletedMessages });
  });

  // 浏览器会自动请求 favicon,不给就在控制台留一条 404
  app.get("/admin/api/imports", async (c) => {
    const query = (c.req.query("q") ?? "").trim().toLowerCase();
    const queue = (await options.knowledgeIndex?.queue.list()) ?? new Map();
    const documents = (await listKnowledgeDocuments(db, "general")).filter((document) => {
      if (!query) return true;
      return `${document.title}\n${document.content}`.toLowerCase().includes(query);
    });
    const items = await Promise.all(documents.map(async (document) => ({
      ...document,
      analysis: await getDocumentAnalysis(db, document.id),
      queue: queue.get(document.id) ?? null,
    })));
    return c.json({ documents: items });
  });

  app.post("/admin/api/imports", async (c) => {
    try {
        const body = await c.req.parseBody();
        const file = body.file instanceof File ? body.file : undefined;
        if (!file) return c.json({ errors: ["请选择文件"] }, 400);
        const extension = file.name.split(".").pop()?.toLowerCase();
      const buffer = Buffer.from(await file.arrayBuffer());
      if (["xlsx", "xls", "csv"].includes(extension ?? "")) {
        const rows = parseWorkbook(buffer, file.name);
        const report = await importProductRows(db, rows, file.name);
        if (report.okRows > 0) await onCatalogChanged?.();
        return c.json({ type: "product_import", report });
      }
      const knowledgeText = await extractKnowledgeDocumentText(buffer, file.name);
      if (extension === "pdf" && isExplicitPriceTable(knowledgeText.content)) {
        const priceFile = new File([new Uint8Array(buffer)], file.name, { type: file.type || "application/pdf" });
        const result = await importPricePdf(db, priceFile);
        return c.json({ type: "price_pdf", versionId: result.versionId, errors: result.errors });
      }
      const detected = analyzeDocument(file.name, knowledgeText.content);
      const documentId = await importKnowledgeDocument(db, {
        scope: "general",
        title: String(body.title ?? "").trim() || file.name,
        content: knowledgeText.content,
      });
      await saveDocumentAnalysis(db, documentId, file.name, detected, knowledgeText.sourceType);
      if (options.knowledgeIndex) {
        try {
          await options.knowledgeIndex.indexDocument(documentId);
        } catch (error) {
          await options.knowledgeIndex.queue.enqueue(documentId, error instanceof Error ? error.message : String(error));
        }
      }
      options.onKnowledgeChanged?.();
      return c.json({ type: "knowledge", documentId });
    } catch (error) {
      return c.json({ errors: [error instanceof Error ? error.message : "资料导入失败"] }, 400);
    }
  });

  app.patch("/admin/api/imports/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const body = await c.req.json<{ status?: unknown }>();
    const status = body.status === "disabled" ? "disabled" : "active";
    await setKnowledgeDocumentStatus(db, id, status);
    options.onKnowledgeChanged?.();
    return c.json({ id, status });
  });

  app.delete("/admin/api/imports/:id", async (c) => {
    const id = Number(c.req.param("id"));
    await deleteKnowledgeDocument(db, id, options.knowledgeIndex?.semanticIndex);
    options.onKnowledgeChanged?.();
    return c.body(null, 204);
  });

  app.get("/admin/api/price-review/by-document/:documentId", async (c) => {
    const documentId = Number(c.req.param("documentId"));
    const batch = (await db.query<{ id: number }>("SELECT id FROM price_review_batches WHERE document_id = $1 ORDER BY id DESC LIMIT 1", [documentId])).rows[0];
    return batch ? c.json({ id: Number(batch.id) }) : c.json({ error: "未找到该资料的价格审核批次" }, 404);
  });

  app.get("/admin/api/price-review/:id", async (c) => {
    const batch = await getPriceReviewBatch(db, Number(c.req.param("id")));
    if (!batch) return c.json({ error: "未找到该报价批次" }, 404);
    return c.json({ batch });
  });

  app.patch("/admin/api/price-review/candidates/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const body = await c.req.json<Partial<{ productCode: string; productName: string; specification: string; minQty: number; maxQty: number | null; unitPriceMinor: number; unitPrice: number; currency: string; moq: number | null }>>();
    const input: Parameters<typeof updatePriceReviewCandidate>[2] = {};
    if (body.productCode !== undefined) input.productCode = String(body.productCode).trim();
    if (body.productName !== undefined) input.productName = String(body.productName).trim();
    if (body.specification !== undefined) input.specification = String(body.specification).trim();
    if (body.minQty !== undefined) input.minQty = Number(body.minQty);
    if (body.maxQty !== undefined) input.maxQty = body.maxQty === null ? null : Number(body.maxQty);
    if (body.unitPriceMinor !== undefined || body.unitPrice !== undefined) input.unitPriceMinor = body.unitPriceMinor !== undefined ? Number(body.unitPriceMinor) : Math.round(Number(body.unitPrice) * 100);
    if (body.currency !== undefined) input.currency = String(body.currency || "USD");
    if (body.moq !== undefined) input.moq = body.moq === null ? null : Number(body.moq);
    await updatePriceReviewCandidate(db, id, input);
    return c.json({ id });
  });

  app.delete("/admin/api/price-review/candidates/:id", async (c) => {
    await deletePriceReviewCandidate(db, Number(c.req.param("id")));
    return c.body(null, 204);
  });

  app.post("/admin/api/price-review/:id/confirm", async (c) => {
    const id = Number(c.req.param("id"));
    const result = await applyPriceReviewBatch(db, id);
    if (result.ok) {
      await onCatalogChanged?.();
      return c.json({ ok: true });
    }
    return c.json({ ok: false, errors: result.errors }, 400);
  });

  app.post("/admin/api/price-pdf", async (c) => {
    const body = await c.req.parseBody();
    if (!(body.file instanceof File)) return c.json({ errors: ["请选择 PDF 文件"] }, 400);
    try {
      const result = await importPricePdf(db, body.file);
      return c.json({ versionId: result.versionId, errors: result.errors });
    } catch (error) {
      return c.json({ errors: [error instanceof Error ? error.message : "PDF 解析失败"] }, 400);
    }
  });

  app.get("/admin/api/price-pdf/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const version = (await db.query<{ id: number; status: string; parserType: string; validationErrors: string }>("SELECT id, status, parser_type AS \"parserType\", validation_errors AS \"validationErrors\" FROM price_versions WHERE id = $1", [id])).rows[0];
    if (!version) return c.json({ error: "Price version not found" }, 404);
    const rows = (await db.query<{ id: number; sku: string; productName: string; specification: string; priceUsdMinor: number; price20: number | null; price50: number | null; report: string | null; sourcePage: number; sourceRowIndex: number }>("SELECT id, sku, product_name AS \"productName\", specification, price_usd_minor AS \"priceUsdMinor\", price_tier_20_minor AS price20, price_tier_50_minor AS price50, test_report_url AS report, source_page AS \"sourcePage\", source_row_index AS \"sourceRowIndex\" FROM price_version_items WHERE price_version_id = $1 ORDER BY source_page, source_row_index, id", [id])).rows;
    const issues = await getPriceVersionValidationIssues(db, id);
    const diffs = await getPriceVersionDiff(db, id);
    return c.json({ version, rows, issues, diffs });
  });

  app.post("/admin/api/price-pdf/:id/reparse", async (c) => {
    try {
      const result = await reparseStoredPricePdf(db, Number(c.req.param("id")));
      return c.json({ versionId: result.versionId, errors: result.errors });
    } catch (error) {
      return c.json({ errors: [error instanceof Error ? error.message : "PDF 重新解析失败"] }, 400);
    }
  });

  app.patch("/admin/api/price-pdf/:versionId/items/:id", async (c) => {
    const versionId = Number(c.req.param("versionId"));
    const id = Number(c.req.param("id"));
    const version = (await db.query<{ status: string }>("SELECT status FROM price_versions WHERE id = $1", [versionId])).rows[0];
    if (version?.status === "published") return c.json({ error: "已发布版本不可直接修改" }, 409);
    const body = await c.req.json<{ sku?: unknown; productName?: unknown; specification?: unknown; priceUsd?: unknown; price20?: unknown; price50?: unknown; report?: unknown }>();
    const report = String(body.report ?? "").trim();
    const sku = normalizePriceVersionSku(String(body.sku ?? ""));
    const productName = String(body.productName ?? "").trim();
    const priceUsd = Math.round(Number(body.priceUsd) * 100);
    const price20 = String(body.price20 ?? "").trim() ? Math.round(Number(body.price20) * 100) : null;
    const price50 = String(body.price50 ?? "").trim() ? Math.round(Number(body.price50) * 100) : null;
    const errors = [
      !sku ? "SKU 不能为空" : "",
      !productName ? "产品名称不能为空" : "",
      !Number.isInteger(priceUsd) || priceUsd <= 0 ? "USD 价格必须是正数" : "",
      price20 !== null && (!Number.isInteger(price20) || price20 <= 0) ? "20+ 价格必须是正数或留空" : "",
      price50 !== null && (!Number.isInteger(price50) || price50 <= 0) ? "50+ 价格必须是正数或留空" : "",
      report && !/^https?:\/\//iu.test(report) ? "报告链接必须是 HTTP(S) 地址" : "",
    ].filter(Boolean);
    if (errors.length) return c.json({ errors }, 400);
    const existingRow = (await db.query<{ productName: string }>("SELECT product_name AS \"productName\" FROM price_version_items WHERE id = $1 AND price_version_id = $2", [id, versionId])).rows[0];
    await db.withTransaction(async (client) => {
      if (existingRow && existingRow.productName !== productName) {
        await client.query("UPDATE price_version_items SET product_name = $1 WHERE price_version_id = $2 AND product_name = $3", [productName, versionId, existingRow.productName]);
      }
      await client.query("UPDATE price_version_items SET sku = $1, product_name = $2, specification = $3, price_usd_minor = $4, price_tier_20_minor = $5, price_tier_50_minor = $6, test_report_url = $7 WHERE id = $8 AND price_version_id = $9", [sku, productName, String(body.specification ?? "").trim(), priceUsd, price20, price50, report || null, id, versionId]);
    });
    await refreshPriceVersionValidation(db, versionId);
    return c.json({ id, versionId });
  });

  app.delete("/admin/api/price-pdf/:versionId/items/:id", async (c) => {
    const versionId = Number(c.req.param("versionId"));
    const version = (await db.query<{ status: string }>("SELECT status FROM price_versions WHERE id = $1", [versionId])).rows[0];
    if (version?.status === "published") return c.json({ error: "已发布版本不可直接删除记录" }, 409);
    await db.query("DELETE FROM price_version_items WHERE id = $1 AND price_version_id = $2", [Number(c.req.param("id")), versionId]);
    await refreshPriceVersionValidation(db, versionId);
    return c.body(null, 204);
  });

  app.post("/admin/api/price-pdf/:id/publish", async (c) => {
    const id = Number(c.req.param("id"));
    const result = await publishPriceVersion(db, id);
    if (result.ok) {
      await onCatalogChanged?.();
      return c.json({ ok: true });
    }
    return c.json({ ok: false, errors: result.errors.map(formatPriceValidationIssue) }, 400);
  });

  app.post("/admin/api/price-pdf/:id/cancel", async (c) => {
    await discardPricePdfDraft(db, Number(c.req.param("id")));
    return c.json({ ok: true });
  });

  app.get("/favicon.ico", (c) => c.body(null, 204));

  // ── 产品与价格 ─────────────────────────────────────────────
  const productsPage = async (errors: string[] = [], notice = "", query = "", page = 1): Promise<string> => {
    const pageSize = 20;
    const total = await countProducts(db, query);
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const currentPage = Math.min(Math.max(1, page), pageCount);
    const products = await listProducts(db, { query, limit: pageSize, offset: (currentPage - 1) * pageSize });
    const rowParts: string[] = [];
    for (const p of products) {
      const rules = await getPriceRules(db, p.id);
      const priceCell =
        rules.length === 0
          ? '<span class="empty">暂无价格</span>'
          : rules
              .map(
                (r) =>
                  `${r.minQty}–${r.maxQty ?? "不封顶"}:${formatMinor(r.unitPriceMinor)} ${escapeHtml(r.currency)}`,
              )
              .join("<br>");
      rowParts.push(`<tr>
        <td><code>${escapeHtml(p.code)}</code></td>
        <td>${multilineHtml(p.name)}<div class="hint">${multilineHtml(p.spec ?? "")}</div></td>
        <td>${priceCell}</td>
        <td>${p.testReportUrl ? `<a href="${escapeHtml(p.testReportUrl)}" target="_blank" rel="noreferrer">查看报告</a>` : '<span class="empty">-</span>'}</td>
        <td><div class="product-actions">
          <button class="faq-action edit-action" type="button" data-code="${escapeHtml(p.code)}" data-name="${escapeHtml(p.name)}" data-description="${escapeHtml(p.description ?? "")}" data-spec="${escapeHtml(p.spec ?? "")}" data-image="${escapeHtml(p.imageUrl ?? "")}" data-report="${escapeHtml(p.testReportUrl ?? "")}" data-rules="${escapeHtml(rulesToText(rules))}" onclick="openProductEdit(this)">编辑</button>
          <form method="post" action="/admin/products/delete">
            <input type="hidden" name="code" value="${escapeHtml(p.code)}">
            <button class="faq-action delete-action" type="submit">删除</button>
          </form>
        </div></td>
      </tr>`);
    }
    const rows = rowParts.join("");

    return layout(
      "产品与价格",
      "/admin/products",
      `${errorBox(errors)}${okBox(notice)}
      <div class="card">
        <div class="product-list-toolbar"><form method="get" action="/admin/products" class="search-form"><label for="product-search">Search products</label><input id="product-search" name="q" value="${escapeHtml(query)}" placeholder="SKU, name, specification"><button type="submit">Search</button>${query ? '<a class="cancel-link" href="/admin/products">Clear</a>' : ""}</form><button type="button" class="add-product-button" onclick="openProductCreate()">新增产品</button></div>
        <table>
          <tr><th>编码</th><th>名称 / 规格</th><th>价格档位</th><th>测试报告</th><th></th></tr>
          ${rows || '<tr><td colspan="5" class="empty">还没有产品,用下面的表单或批量导入添加。</td></tr>'}
        </table>
        ${pageCount > 1 ? `<div class="pagination"><span>Page ${currentPage} / ${pageCount}</span>${currentPage > 1 ? `<a class="page-button" href="/admin/products?q=${encodeURIComponent(query)}&page=${currentPage - 1}">Previous</a>` : ""}${currentPage < pageCount ? `<a class="page-button" href="/admin/products?q=${encodeURIComponent(query)}&page=${currentPage + 1}">Next</a>` : ""}</div>` : ""}
        <dialog id="product-edit-dialog"><form method="post" action="/admin/products" class="product-edit-form"><div class="dialog-body"><h2 id="product-dialog-title">编辑产品</h2><input type="hidden" name="originalCode" id="product-edit-original"><label>产品编码</label><input name="code" id="product-edit-code" required><label>产品名称</label><input name="name" id="product-edit-name" required><label>描述</label><input name="description" id="product-edit-description"><label>规格</label><input name="spec" id="product-edit-spec"><label>图片链接</label><input name="imageUrl" id="product-edit-image"><label>测试报告链接</label><input name="testReportUrl" id="product-edit-report" type="url"><label>价格档位</label><textarea name="rules" id="product-edit-rules" required placeholder="1|19|12.00|USD|1&#10;20|49|10.00|USD|1&#10;50||8.00|USD|1"></textarea><div class="hint">每行一个档位：数量下限|数量上限|单价|币种|起订量。上限留空表示不封顶。</div><div class="form-actions"><button type="submit">保存</button><button type="button" class="secondary" onclick="this.closest('dialog').close()">取消</button></div></div></form></dialog>
        <script>function setProductDialog(values,title){const d=document.getElementById("product-edit-dialog");["code","name","description","spec","image","report","rules"].forEach((key)=>{const el=document.getElementById("product-edit-"+key);if(el)el.value=values[key]||"";});document.getElementById("product-edit-original").value=values.code||"";document.getElementById("product-dialog-title").textContent=title;d.showModal();}function openProductEdit(button){setProductDialog(button.dataset,"编辑产品");}function openProductCreate(){setProductDialog({},"新增产品");}</script>
      </div>
      <div class="card">
        <h2>新增 / 修改产品</h2>
        <form method="post" action="/admin/products" class="legacy-product-form">
          <label>产品编码(已存在则更新)</label><input name="code" required>
          <label>产品名称</label><input name="name" required>
          <label>描述</label><input name="description">
          <label>规格</label><input name="spec">
          <label>图片链接</label><input name="imageUrl">
          <label>测试报告链接</label><input name="testReportUrl" type="url">
          <label>价格档位</label>
          <textarea name="rules" placeholder="1|99|12.00|CNY|10&#10;100||9.00|CNY|10"></textarea>
          <div class="hint">
            每行一个档位:<code>数量下限|数量上限|单价(元)|币种|起订量</code><br>
            上限留空表示不封顶。档位为闭区间——写 1|99 时,买 99 件走这一档,买 100 件走下一档。<br>
            档位之间不能重叠,否则同一数量会有两个价格。
          </div>
          <button type="submit">保存</button>
        </form>
      </div>`,
    );
  };

  app.get("/admin/products", async (c) => c.html(await productsPage([], c.req.query("notice") === "published" ? "价格版本已发布，产品列表已同步更新。" : "", c.req.query("q") ?? "", Number(c.req.query("page") ?? "1"))));

  app.get("/admin/products/edit", async (c) => {
    const code = c.req.query("code") ?? "";
    const product = await getProductByCode(db, code);
    if (!product) return c.text("Product not found", 404);

    const rules = rulesToText(await getPriceRules(db, product.id));
    return c.html(
      layout(
        "编辑产品",
        "/admin/products",
        `<div class="card product-edit-card">
          <div class="product-edit-heading"><div><div class="eyebrow">产品管理 / 编辑</div><h2>编辑产品信息</h2></div><a class="cancel-link" href="/admin/products">返回产品列表</a></div>
          <div class="product-edit-divider"></div>
          <form method="post" action="/admin/products" class="product-edit-form">
            <div class="form-grid">
            <div class="form-field"><label>产品编码</label><input name="code" value="${escapeHtml(product.code)}" required></div>
            <div class="form-field"><label>产品名称</label><input name="name" value="${escapeHtml(product.name)}" required></div>
            <div class="form-field"><label>描述</label><input name="description" value="${escapeHtml(product.description ?? "")}"></div>
            <div class="form-field"><label>规格</label><input name="spec" value="${escapeHtml(product.spec ?? "")}"></div>
            <div class="form-field form-field-wide"><label>图片链接</label><input name="imageUrl" value="${escapeHtml(product.imageUrl ?? "")}"></div>
            <div class="form-field form-field-wide"><label>价格档位</label><textarea name="rules" required>${escapeHtml(rules)}</textarea></div>
            <div class="hint form-field-wide">每行一个档位:<code>数量下限|数量上限|单价(元)|币种|起订量</code>。保存后旧价格档位会整体替换。</div>
            </div>
            <div class="form-actions"><button type="submit">保存修改</button><a class="cancel-link" href="/admin/products">取消</a></div>
          </form>
        </div>`,
      ),
    );
  });

  app.post("/admin/products", async (c) => {
    const body = await c.req.parseBody();
    const rulesText = String(body.rules ?? "");
    const parsed = parseRulesText(rulesText);
    if (!parsed.ok) {
      return c.html(await productsPage(parsed.errors), 400);
    }

    const result = await upsertProduct(db, {
      code: String(body.code ?? ""),
      name: String(body.name ?? ""),
      description: String(body.description ?? "") || null,
      spec: String(body.spec ?? "") || null,
      imageUrl: String(body.imageUrl ?? "") || null,
      testReportUrl: String(body.testReportUrl ?? "") || null,
      priceRules: parsed.rules,
    });
    if (!result.ok) {
      return c.html(await productsPage(result.errors), 400);
    }
    const name = String(body.name ?? "");
    await syncProductDescriptionByName(db, name, String(body.description ?? "") || null);
    // Same-name SKUs share descriptions, so refresh every affected vector,
    // rather than rebuilding the entire catalog for a single edit.
    const changedCodes = (await listProducts(db, { query: name }))
      .filter((product) => product.name === name.trim())
      .map((product) => product.code);
    await onCatalogChanged?.(changedCodes);
    return c.redirect("/admin/products", 302);
  });

  app.post("/admin/products/delete", async (c) => {
    const body = await c.req.parseBody();
    const product = await getProductByCode(db, String(body.code ?? ""));
    if (product) {
      await db.query("DELETE FROM products WHERE id = $1", [product.id]);
      await onCatalogChanged?.();
    }
    return c.redirect("/admin/products", 302);
  });

  // ── FAQ ────────────────────────────────────────────────────
  const faqsPage = async (errors: string[] = [], page = 1, editingFaq?: Awaited<ReturnType<typeof listFaqs>>[number], query = ""): Promise<string> => {
    const pageSize = 8;
    const total = await countFaqs(db, query);
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const currentPage = Math.min(Math.max(1, page), pageCount);
    const rows = (await listFaqsWithStatus(db, { query, limit: pageSize, offset: (currentPage - 1) * pageSize }))
      .map(
        (f) => `<tr${editingFaq?.id === f.id ? ' class="selected-row"' : ""}>
          <td>${escapeHtml(f.question)}</td>
          <td class="faq-answer-cell">${escapeHtml(f.answer)}</td>
          <td><span class="status ${f.status === "active" ? "success" : "muted"}">${f.status === "active" ? "启用" : "停用"}</span></td>
          <td><div class="faq-actions">
            <a class="faq-action edit-action" href="/admin/faqs?edit=${f.id}&page=${currentPage}">编辑</a>
            <form method="post" action="/admin/faqs/delete">
              <input type="hidden" name="id" value="${f.id}">
              <button class="faq-action delete-action" type="submit">删除</button>
            </form>
            <form method="post" action="/admin/faqs/status"><input type="hidden" name="id" value="${f.id}"><input type="hidden" name="status" value="${f.status === "active" ? "disabled" : "active"}"><button class="secondary" type="submit">${f.status === "active" ? "停用" : "启用"}</button></form>
          </div></td>
        </tr>`,
      )
      .join("");

    const pagination = pageCount <= 1
      ? ""
      : `<div class="pagination" aria-label="FAQ 分页">
          ${currentPage > 1 ? `<a class="page-button" href="/admin/faqs?page=${currentPage - 1}">上一页</a>` : '<span class="page-button disabled">上一页</span>'}
          <span class="page-count">第 ${currentPage} / ${pageCount} 页</span>
          ${currentPage < pageCount ? `<a class="page-button" href="/admin/faqs?page=${currentPage + 1}">下一页</a>` : '<span class="page-button disabled">下一页</span>'}
        </div>`;

    const editor = editingFaq
      ? `<h2>编辑问题</h2><div class="hint editor-state">正在编辑第 ${editingFaq.id} 条问题，保存后返回当前列表。</div>`
      : `<h2>新增问题</h2><div class="hint editor-state">新增内容会立即进入问答检索。</div>`;

    return layout(
      "常见问题",
      "/admin/faqs",
      `${errorBox(errors)}
      <form method="get" action="/admin/faqs" class="search-form"><label for="faq-search">搜索常见问题</label><input id="faq-search" name="q" value="${escapeHtml(query)}" placeholder="搜索问题或标准答案"><button type="submit">搜索</button>${query ? '<a class="cancel-link" href="/admin/faqs">清除</a>' : ""}</form>
      <div class="faq-layout">
      <section class="card faq-panel faq-list-panel"><div class="faq-panel-heading"><h2>问题列表</h2><span class="faq-total">共 ${total} 条</span></div><div class="table-scroll"><table>
        <tr><th>问题</th><th>标准答案</th><th>状态</th><th></th></tr>
        ${rows || '<tr><td colspan="3" class="empty">还没有常见问题。</td></tr>'}
      </table></div>${pagination}</section>
      <section class="card faq-panel faq-editor-panel">
        ${editor}
        <form method="post" action="/admin/faqs">
          ${editingFaq ? `<input type="hidden" name="id" value="${editingFaq.id}">` : ""}
          <label>问题</label><input name="question" value="${editingFaq ? escapeHtml(editingFaq.question) : ""}" required>
          <label>标准答案</label><textarea name="answer" required>${editingFaq ? escapeHtml(editingFaq.answer) : ""}</textarea>
          <div class="hint">机器人命中时会以这里的答案为准转述，并按客户语言改写措辞，但不会改变其中的事实与数字。</div>
          <button type="submit">${editingFaq ? "保存修改" : "保存问题"}</button>
          ${editingFaq ? '<a class="cancel-link" href="/admin/faqs">取消编辑</a>' : ""}
        </form>
      </section></div>`,
    );
  };

  app.get("/admin/faqs", async (c) => {
    const page = Number(c.req.query("page") ?? "1");
    const query = c.req.query("q") ?? "";
    const editId = Number(c.req.query("edit") ?? "");
    const editingFaq = Number.isInteger(editId) && editId > 0 ? (await listFaqsWithStatus(db)).find((item) => item.id === editId) : undefined;
    return c.html(await faqsPage([], Number.isFinite(page) ? page : 1, editingFaq, query));
  });

  app.get("/admin/faqs/edit", async (c) => {
    const id = Number(c.req.query("id"));
    const faq = (await listFaqs(db)).find((item) => item.id === id);
    if (!faq) return c.text("FAQ not found", 404);

    return c.redirect(`/admin/faqs?edit=${faq.id}`, 302);
  });

  app.post("/admin/faqs", async (c) => {
    const body = await c.req.parseBody();
    const question = String(body.question ?? "").trim();
    const answer = String(body.answer ?? "").trim();
    if (!question || !answer) {
      return c.html(await faqsPage(["问题与答案都不能为空"]), 400);
    }
    const rawId = String(body.id ?? "").trim();
    const id = rawId === "" ? undefined : Number(rawId);
    if (id !== undefined && (!Number.isInteger(id) || id <= 0)) {
      return c.html(await faqsPage(["FAQ ID 无效"]), 400);
    }
    await upsertFaq(db, { ...(id === undefined ? {} : { id }), question, answer });
    if (options.faqIndex) await indexFaq(db, id ?? Number(((await db.query<{ id: number }>("SELECT id FROM faqs WHERE question = $1 ORDER BY id DESC LIMIT 1", [question])).rows[0]!).id), options.faqIndex.provider, options.faqIndex.semanticIndex);
    options.onKnowledgeChanged?.();
    return c.redirect("/admin/faqs", 302);
  });

  app.post("/admin/faqs/delete", async (c) => {
    const body = await c.req.parseBody();
    await deleteFaq(db, Number(body.id));
    await options.faqIndex?.semanticIndex.removeFaq(Number(body.id));
    options.onKnowledgeChanged?.();
    return c.redirect("/admin/faqs", 302);
  });
  app.post("/admin/faqs/status", async (c) => {
    const body = await c.req.parseBody();
    await setFaqStatus(db, Number(body.id), body.status === "disabled" ? "disabled" : "active");
    if (options.faqIndex) await indexFaq(db, Number(body.id), options.faqIndex.provider, options.faqIndex.semanticIndex);
    options.onKnowledgeChanged?.();
    return c.redirect("/admin/faqs", 302);
  });

  // ── 转人工 ─────────────────────────────────────────────────
  app.get("/admin/escalations", async (c) => {
    const rows = (await listEscalations(db))
      .map(
        (e) => `<tr>
          <td>${escapeHtml(e.waId)}</td>
          <td>${escapeHtml(e.reason)}</td>
          <td>${new Date(e.createdAt).toLocaleString("zh-CN")}</td>
          <td>${e.status === "pending" ? "待处理" : "已处理"}</td>
          <td>${
            e.status === "pending"
              ? `<form method="post" action="/admin/escalations/handle">
                   <input type="hidden" name="id" value="${e.id}">
                   <button class="danger" type="submit">标记已处理</button>
                 </form>`
              : ""
          }</td>
        </tr>`,
      )
      .join("");

    return c.html(
      layout(
        "转人工",
        "/admin/escalations",
        `<div class="card"><table>
          <tr><th>客户号码</th><th>原因</th><th>时间</th><th>状态</th><th></th></tr>
          ${rows || '<tr><td colspan="5" class="empty">暂无待跟进的会话。</td></tr>'}
        </table></div>`,
      ),
    );
  });

  app.post("/admin/escalations/handle", async (c) => {
    const body = await c.req.parseBody();
    await markEscalationHandled(db, Number(body.id));
    return c.redirect("/admin/escalations", 302);
  });

  // ── 设置 ───────────────────────────────────────────────────
  const settingsPage = async (errors: string[] = [], notice = ""): Promise<string> => {
    const s = await getAllSettings(db);
    return layout(
      "设置",
      "/admin/settings",
      `${errorBox(errors)}${okBox(notice)}
      <div class="card"><form method="post" action="/admin/settings">
        <label>店铺名称(机器人自我介绍用)</label>
        <input name="shopName" value="${escapeHtml(s.shopName)}">
        <label>回复延迟下限(毫秒)</label>
        <input name="delayMinMs" value="${escapeHtml(s.delayMinMs)}">
        <label>回复延迟上限(毫秒)</label>
        <input name="delayMaxMs" value="${escapeHtml(s.delayMaxMs)}">
        <label>连发合并窗口(毫秒)</label>
        <input name="debounceMs" value="${escapeHtml(s.debounceMs)}">
        <div class="hint">客户连着发几条时,在这个窗口内的消息会合并成一次回复,更像真人。</div>
        <label>上下文记忆条数(${CONTEXT_MESSAGE_LIMIT_MIN}–${CONTEXT_MESSAGE_LIMIT_MAX})</label>
        <input name="contextMessageLimit" value="${escapeHtml(s.contextMessageLimit)}">
        <div class="hint">机器人往前记多少条对话(客户与回复各算一条)。调大更不容易忘事,但每轮成本更高;调小更省,但可能重复追问。会话回收时机由系统按此值自动推算,无需另设。</div>
        <label>全局回复策略 (markdown, 可选)</label>
        <textarea name="replyStrategy" rows="6" placeholder="Language-neutral reply strategy appended to the system prompt…">${escapeHtml(s.replyStrategy)}</textarea>
        <div class="hint">例如语气、长度、是否列举目录。改完保存即进 system prompt,无需改代码。</div>
        <label>全局多轮策略 (markdown, 可选)</label>
        <textarea name="multiTurnStrategy" rows="6" placeholder="Language-neutral multi-turn strategy…">${escapeHtml(s.multiTurnStrategy)}</textarea>
        <div class="hint">例如缺槽位如何追问、换话题以最新意图为准。场景细节仍由 skills 控制。</div>
        <button type="submit">保存</button>
      </form></div>
      <div class="card"><h2>重置 WhatsApp 测试会话</h2>
        <form method="post" action="/admin/conversations/reset" onsubmit="return confirm('确定清除此手机号的聊天上下文吗？')">
          <label>WhatsApp 手机号</label>
          <input name="waId" inputmode="numeric" placeholder="例如 8613941793432" required>
          <div class="hint">清除该号码的聊天历史和内存会话，使下一条消息按最新规则重新开始。不会删除产品、知识库、价格或转人工工单。</div>
          <button type="submit" class="danger">清除该号码的对话上下文</button>
        </form>
      </div>`,
    );
  };

  app.get("/admin/settings", async (c) => c.html(await settingsPage()));

  app.post("/admin/settings", async (c) => {
    const body = await c.req.parseBody();
    const errors: string[] = [];
    const numeric: SettingKey[] = ["delayMinMs", "delayMaxMs", "debounceMs"];

    for (const key of numeric) {
      if (body[key] === undefined) continue;
      const value = Number(body[key]);
      if (!Number.isFinite(value) || value < 0) {
        errors.push(`${key} 必须是非负数字`);
      }
    }

    // Reject out-of-range values rather than silently clamping: an operator who
    // typed 500 should be told it did not take effect. The runtime clamps too,
    // because settings can also be written straight to the database.
    if (body.contextMessageLimit !== undefined) {
      const value = Number(body.contextMessageLimit);
      if (!Number.isInteger(value) || value < CONTEXT_MESSAGE_LIMIT_MIN || value > CONTEXT_MESSAGE_LIMIT_MAX) {
        errors.push(`上下文记忆条数必须是 ${CONTEXT_MESSAGE_LIMIT_MIN}–${CONTEXT_MESSAGE_LIMIT_MAX} 之间的整数`);
      }
    }
    if (errors.length > 0) {
      return c.html(await settingsPage(errors), 400);
    }

    const textKeys: SettingKey[] = [
      "shopName",
      "replyStrategy",
      "multiTurnStrategy",
    ];
    for (const key of [...numeric, "contextMessageLimit" as SettingKey, ...textKeys]) {
      if (body[key] !== undefined) {
        await setSetting(db, key, String(body[key]));
      }
    }
    onSettingsUpdated?.();
    return c.html(await settingsPage([], "已保存,立即生效(无需重启)"));
  });

  app.post("/admin/conversations/reset", async (c) => {
    const body = await c.req.parseBody();
    const rawWaId = String(body.waId ?? "").trim();
    const waId = rawWaId.replace(/[+\s()-]/gu, "");
    if (!/^\d{6,20}$/u.test(waId)) {
      return c.html(await settingsPage(["请输入有效的 WhatsApp 手机号，只能包含数字及常见分隔符。"]), 400);
    }

    const deletedMessages = await clearConversationHistory(db, waId);
    await options.onConversationReset?.(waId);
    return c.html(await settingsPage([], `已清除 ${waId} 的 ${deletedMessages} 条历史消息；下一条消息将使用最新会话状态。`));
  });

  async function knowledgePage(scope: KnowledgeScope, title: string, current: string, notice = "", errors: string[] = []): Promise<string> {
    const queue = (await options.knowledgeIndex?.queue.list()) ?? new Map();
    const documents = await listKnowledgeDocuments(db, scope);
    const rowParts: string[] = [];
    for (const document of documents) {
      const analysis = await getDocumentAnalysis(db, document.id);
      const queueEntry = queue.get(document.id);
      let badge = "";
      if (queueEntry?.status === "pending") {
        badge = `<span class="status warn">整理中(重试 ${queueEntry.retryCount}/${queueEntry.maxRetries})</span>`;
      } else if (queueEntry?.status === "failed") {
        badge = `<span class="status error" title="${escapeHtml(queueEntry.lastError ?? "")}">整理失败</span>`;
      } else {
        badge = `<span class="status ${document.status === "active" ? "success" : "muted"}">${document.status === "active" ? "可用" : "已停用"}</span>`;
      }
      rowParts.push(`<tr>
        <td>${escapeHtml(document.title)}</td>
        <td>${badge}${analysis ? `<div class="hint">${escapeHtml(analysis.documentType)} · ${escapeHtml(analysis.summary)}</div>` : ""}</td>
        <td>${new Date(document.updatedAt).toLocaleString("zh-CN")}</td>
        <td><div class="product-actions">${analysis?.extractionStatus === "needs_review" ? `<a class="faq-action edit-action" href="${current}/review?id=${document.id}">审核资料</a>` : ""}<form method="post" action="${current}/status"><input type="hidden" name="id" value="${document.id}"><input type="hidden" name="status" value="${document.status === "active" ? "disabled" : "active"}"><button class="secondary" type="submit">${document.status === "active" ? "停用" : "启用"}</button></form><form method="post" action="${current}/delete"><input type="hidden" name="id" value="${document.id}"><button class="faq-action delete-action" type="submit">删除</button></form></div></td>
      </tr>`);
    }
    const rows = rowParts.join("");
    const embeddingNotice = options.knowledgeIndex
      ? "向量索引已配置；索引生成期间仍可使用关键词检索。"
      : "未配置 embedding 服务；当前仅使用关键词检索，资料仍可立即使用。";
    return layout(title, current, `${errorBox(errors)}${okBox(notice)}<p class="hint">${embeddingNotice}</p>
      <div class="card"><table><tr><th>资料名称</th><th>状态</th><th>最近更新</th><th></th></tr>${rows || '<tr><td colspan="4" class="empty">还没有导入资料。</td></tr>'}</table></div>
      <div class="card"><h2>导入资料</h2><form method="post" action="${current}" enctype="multipart/form-data">
        <label>资料名称</label><input name="title" placeholder="例如：2026 退换货政策" required>
        <label>选择文件</label><input type="file" name="file" accept=".txt,.md,.csv,.xlsx,.xls,.pdf,.docx">
        <div class="hint">支持 PDF、Word、TXT、Markdown、CSV 和 Excel。产品资料中的清晰价格表可生成待确认报价，确认前不会影响客户报价。</div>
        <label>或直接粘贴资料内容</label><textarea name="content" placeholder="粘贴政策、产品说明或售后资料"></textarea>
        <button type="submit">导入并立即生效</button>
      </form></div>`);
  }

  const importPageUrl = (query = "", page = 1, notice = ""): string => {
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    if (page > 1) params.set("page", String(page));
    if (notice) params.set("notice", notice);
    const suffix = params.toString();
    return `/admin/import${suffix ? `?${suffix}` : ""}`;
  };

  const unifiedImportPage = async (errors: string[] = [], notice = "", query = "", page = 1): Promise<string> => {
    const pageSize = 10;
    const normalizedQuery = query.trim().toLowerCase();
    const allDocuments = await listKnowledgeDocuments(db, "general");
    const documents = allDocuments.filter((document) => {
      if (!normalizedQuery) return true;
      return `${document.title}\n${document.content}`.toLowerCase().includes(normalizedQuery);
    });
    const pageCount = Math.max(1, Math.ceil(documents.length / pageSize));
    const currentPage = Math.min(Math.max(1, page), pageCount);
    const visibleDocuments = documents.slice((currentPage - 1) * pageSize, currentPage * pageSize);
    const rowParts: string[] = [];
    for (const document of visibleDocuments) {
      const analysis = await getDocumentAnalysis(db, document.id);
      const queueEntry = (await options.knowledgeIndex?.queue.list())?.get(document.id);
      let state: string;
      if (document.status === "disabled") {
        state = '<span class="status muted">已停用</span><div class="hint">此资料不会参与客服检索。</div>';
      } else if (!analysis) {
        state = '<span class="status warn">未识别</span><div class="hint">尚未生成识别结果。</div>';
      } else if (analysis.extractionStatus === "failed") {
        state = `<span class="status error">识别失败</span><div class="hint">${escapeHtml(analysis.summary || "未能从文件中提取可用内容。")}</div>`;
      } else if (analysis.extractionStatus === "needs_review") {
        const label = analysis.documentType === "hplc" ? "需要 OCR" : "待人工确认";
        state = `<span class="status warn">${label}</span><div class="hint">${escapeHtml(analysis.summary || "识别结果不完整，暂不用于自动回复。")}</div>`;
      } else if (queueEntry?.status === "failed") {
        state = `<span class="status error" title="${escapeHtml(queueEntry.lastError ?? "")}">索引失败</span><div class="hint">文本已识别，可通过关键词检索；语义索引重试失败。</div>`;
      } else if (queueEntry?.status === "pending" || queueEntry?.status === "indexing") {
        const retry = queueEntry.retryCount > 0
          ? `语义索引重试中（${queueEntry.retryCount}/${queueEntry.maxRetries}）`
          : "正在建立语义索引";
        state = `<span class="status success">已识别，关键词可检索</span> <span class="status warn"${queueEntry.lastError ? ` title="${escapeHtml(queueEntry.lastError)}"` : ""}>${retry}</span><div class="hint">语义索引只是增强相近问法的召回，不影响当前资料的关键词检索。</div>`;
      } else {
        state = `<span class="status success">已识别，可检索</span><div class="hint">${escapeHtml(analysis.documentType)}${analysis.summary ? ` · ${escapeHtml(analysis.summary)}` : ""}</div>`;
      }
      const returnFields = `<input type="hidden" name="q" value="${escapeHtml(query)}"><input type="hidden" name="page" value="${currentPage}">`;
      rowParts.push(`<tr><td>${escapeHtml(document.title)}</td><td>${state}</td><td>${new Date(document.updatedAt).toLocaleString("zh-CN")}</td><td><div class="product-actions"><form method="post" action="/admin/import/status"><input type="hidden" name="id" value="${document.id}">${returnFields}<input type="hidden" name="status" value="${document.status === "active" ? "disabled" : "active"}"><button class="secondary" type="submit">${document.status === "active" ? "停用" : "启用"}</button></form><form method="post" action="/admin/import/delete" onsubmit="return confirm('确定删除这份资料吗？')"><input type="hidden" name="id" value="${document.id}">${returnFields}<button class="faq-action delete-action" type="submit">删除</button></form></div></td></tr>`);
    }
    const rows = rowParts.join("");
    const pagination = pageCount <= 1 ? "" : `<div class="pagination"><span class="page-count">第 ${currentPage} / ${pageCount} 页，共 ${documents.length} 条</span>${currentPage > 1 ? `<a class="page-button" href="${importPageUrl(query, currentPage - 1)}">上一页</a>` : '<span class="page-button disabled">上一页</span>'}${currentPage < pageCount ? `<a class="page-button" href="${importPageUrl(query, currentPage + 1)}">下一页</a>` : '<span class="page-button disabled">下一页</span>'}</div>`;
    const script = `<script>
      const importForm = document.getElementById("import-form");
      const importSubmit = document.getElementById("import-submit");
      importForm?.addEventListener("submit", () => {
        if (importSubmit) {
          importSubmit.disabled = true;
          importSubmit.textContent = "正在导入...";
        }
      });
    </script>`;
    return layout("统一资料导入", "/admin/import", `${errorBox(errors)}${okBox(notice)}<div class="card"><h2>统一资料导入</h2><p class="hint">明确价格表进入人工审核；其他资料会进入下方列表，并按内容分块建立检索索引。</p><form id="import-form" method="post" action="/admin/import" enctype="multipart/form-data"><label>文件</label><input type="file" name="file" accept=".pdf,.docx,.txt,.md,.csv,.xlsx,.xls" required><label>普通资料标题（可选）</label><input name="title"><button type="submit" id="import-submit">开始导入</button></form></div><div class="card"><h2>已导入资料</h2><form method="get" action="/admin/import" class="search-form"><label for="import-search">搜索资料</label><input id="import-search" name="q" value="${escapeHtml(query)}" placeholder="资料名称或内容"><button type="submit">搜索</button>${query ? '<a class="cancel-link" href="/admin/import">清除</a>' : ""}</form><table><tr><th>资料名称</th><th>真实状态</th><th>最近更新</th><th>操作</th></tr>${rows || '<tr><td colspan="4" class="empty">没有匹配的普通资料。</td></tr>'}</table>${pagination}</div>${script}`);
  };
  app.get("/admin/import", async (c) => {
    const query = c.req.query("q") ?? "";
    const page = Number(c.req.query("page") ?? "1");
    const notices: Record<string, string> = { imported: "资料已导入并加入下方列表。", enabled: "资料已启用。", disabled: "资料已停用，不会参与客服检索。", deleted: "资料已删除。" };
    return c.html(await unifiedImportPage([], notices[c.req.query("notice") ?? ""] ?? "", query, page));
  });
  app.post("/admin/import", async (c) => {
    try {
      const body = await c.req.parseBody();
      const file = body.file instanceof File ? body.file : undefined;
      if (!file) return c.html(await unifiedImportPage(["请选择文件"]), 400);
      const extension = file.name.split(".").pop()?.toLowerCase();
      const buffer = Buffer.from(await file.arrayBuffer());
      if (["xlsx", "xls", "csv"].includes(extension ?? "")) {
        const rows = parseWorkbook(buffer, file.name);
        const report = await importProductRows(db, rows, file.name);
        if (report.okRows > 0) await onCatalogChanged?.();
        return c.html(layout("导入结果", "/admin/import", `<div class="card"><h2>导入完成</h2><p>成功 ${report.okRows} 条，失败 ${report.failedRows} 条。</p>${report.errors.map((error) => `<p class="hint">第 ${error.rowNumber} 行：${escapeHtml(error.message)}</p>`).join("")}<a href="/admin/products">返回产品列表</a></div>`));
      }
      // Resolve the document text through the same native/local/Baidu OCR
      // fallback used by knowledge imports before classifying PDF content.
      // This keeps scanned PDFs from failing before the Baidu fallback runs.
      const knowledgeText = await extractKnowledgeDocumentText(buffer, file.name);
      if (extension === "pdf" && isExplicitPriceTable(knowledgeText.content)) {
        try {
          const priceFile = new File([new Uint8Array(buffer)], file.name, { type: file.type || "application/pdf" });
          const result = await importPricePdf(db, priceFile);
          return c.redirect(`/admin/products/price-pdf/review?id=${result.versionId}&notice=imported`, 303);
        } catch (error) {
          return c.html(await unifiedImportPage([error instanceof Error ? error.message : "价格表解析失败"]), 400);
        }
      }
      const detected = analyzeDocument(file.name, knowledgeText.content);
      const documentId = await importKnowledgeDocument(db, {
        scope: "general",
        title: String(body.title ?? "").trim() || file.name,
        content: knowledgeText.content,
      });
      await saveDocumentAnalysis(db, documentId, file.name, detected, knowledgeText.sourceType);
      if (options.knowledgeIndex) {
        try { await options.knowledgeIndex.indexDocument(documentId); }
        catch (error) { await options.knowledgeIndex.queue.enqueue(documentId, error instanceof Error ? error.message : String(error)); }
      }
      options.onKnowledgeChanged?.();
      return c.redirect(importPageUrl("", 1, "imported"), 303);
    } catch (error) {
      return c.html(await unifiedImportPage([error instanceof Error ? error.message : "资料导入失败，请检查文件后重试。"]), 400);
    }
  });

  app.post("/admin/import/status", async (c) => {
    const body = await c.req.parseBody();
    const id = Number(body.id);
    const status = body.status === "disabled" ? "disabled" : "active";
    const document = (await listKnowledgeDocuments(db, "general")).find((entry) => entry.id === id);
    if (document) {
      await setKnowledgeDocumentStatus(db, id, status);
      options.onKnowledgeChanged?.();
    }
    return c.redirect(importPageUrl(String(body.q ?? ""), Number(body.page ?? "1"), status === "disabled" ? "disabled" : "enabled"), 303);
  });

  app.post("/admin/import/delete", async (c) => {
    const body = await c.req.parseBody();
    const id = Number(body.id);
    const document = (await listKnowledgeDocuments(db, "general")).find((entry) => entry.id === id);
    if (document) {
      await deleteKnowledgeDocument(db, id, options.knowledgeIndex?.semanticIndex);
      options.onKnowledgeChanged?.();
    }
    return c.redirect(importPageUrl(String(body.q ?? ""), Number(body.page ?? "1"), "deleted"), 303);
  });

  for (const [scope, route, title] of [
    ["product", "/admin/products/knowledge", "产品资料"],
    ["general", "/admin/knowledge", "知识资料列表"],
  ] as const) {
    app.get(route, async (c) => c.html(await knowledgePage(scope, title, route)));
    app.get(`${route}/review`, async (c) => {
      const documentId = Number(c.req.query("id"));
      if (scope === "product" && documentId > 0) return c.redirect(`/admin/products/price-review/by-document?docId=${documentId}`, 302);
      const document = (await listKnowledgeDocuments(db, scope)).find((entry) => entry.id === documentId);
      const analysis = await getDocumentAnalysis(db, documentId);
      if (!document || !analysis) return c.text("Document not found", 404);
      const facts = await listDocumentFactsForReview(db, documentId);
      const links = await listDocumentLinksForReview(db, documentId);
      const factRows = facts.map((fact) => `<tr><td>${escapeHtml(fact.productName ?? fact.productCode ?? "-")}</td><td>${escapeHtml(fact.field)}</td><td>${escapeHtml(fact.value)}</td><td>${escapeHtml(fact.evidence)}</td><td>${fact.status === "confirmed" ? "已确认" : "待确认"}</td></tr>`).join("");
      const linkRows = links.map((link) => `<tr><td>${link.pageNumber}</td><td>${escapeHtml(link.productCode ?? "-")}</td><td>${escapeHtml(link.specification ?? "-")}</td><td><a href="${escapeHtml(link.url)}" target="_blank" rel="noreferrer">${escapeHtml(link.label ?? (link.url.startsWith("https://janoshik.com/") ? "Janoshik" : "打开报告"))}</a></td><td><form method="post" action="${route}/review/link"><input type="hidden" name="documentId" value="${documentId}"><input type="hidden" name="id" value="${link.id}"><input name="productCode" value="${escapeHtml(link.productCode ?? "")}" placeholder="产品编码"><input name="productName" value="${escapeHtml(link.productName ?? "")}" placeholder="产品名称"><input name="specification" value="${escapeHtml(link.specification ?? "")}" placeholder="规格"><input name="url" value="${escapeHtml(link.url)}" required><input type="hidden" name="status" value="${link.status === "confirmed" ? "needs_review" : "confirmed"}"><button class="secondary" type="submit">${link.status === "confirmed" ? "取消确认" : "确认"}</button></form><form method="post" action="${route}/review/link/delete"><input type="hidden" name="documentId" value="${documentId}"><input type="hidden" name="id" value="${link.id}"><button class="faq-action delete-action" type="submit">删除</button></form></td></tr>`).join("");
      const linkPanel = links.length ? `<div class="card"><h2>检测报告链接</h2><p class="hint">仅显示 PDF 中真实存在的可点击链接。确认链接只代表“该产品有报告链接”，不代表任何纯度或合格结论。</p><table><tr><th>页码</th><th>产品编码</th><th>规格</th><th>报告</th><th>审核</th></tr>${linkRows}</table></div>` : "";
      const priceForm = analysis.documentType === "catalog" ? `<div class="card"><h2>补录价格规则</h2><p class="hint">按表头填写基础价格和阶梯价格；未提供的档位留空。提交后仍需在价格审核页确认。</p><form method="post" action="${route}/review/price"><input type="hidden" name="id" value="${documentId}"><div class="form-grid"><div class="form-field"><label>产品编码</label><input name="productCode" required></div><div class="form-field"><label>产品名称</label><input name="productName" required></div><div class="form-field"><label>规格</label><input name="specification" required></div><div class="form-field"><label>Price/USD</label><input name="unitPrice" inputmode="decimal"></div><div class="form-field"><label>20+ Kit</label><input name="price20" inputmode="decimal"></div><div class="form-field"><label>50+ Kit</label><input name="price50" inputmode="decimal"></div></div><button type="submit">提交价格审核</button></form></div>` : "";
      return c.html(layout("资料审核", route, `${errorBox([])}<div class="card"><h2>${escapeHtml(document.title)}</h2><p class="hint">${escapeHtml(analysis.summary)}</p><table><tr><th>产品</th><th>字段</th><th>识别值</th><th>原文证据</th><th>状态</th></tr>${factRows || '<tr><td colspan="5" class="empty">没有可自动确认的字段。请保留资料并人工补录。</td></tr>'}</table></div>${linkPanel}${priceForm}${facts.some((fact) => fact.status === "needs_review") ? `<form method="post" action="${route}/review/confirm"><input type="hidden" name="id" value="${documentId}"><button type="submit">确认上述资料可供客服使用</button></form>` : ""}`));
    });
    app.post(`${route}/review/price`, async (c) => {
      const body = await c.req.parseBody();
      const number = (name: string): number | null => { const value = Number(body[name]); return Number.isFinite(value) && value > 0 ? value : null; };
      const productCode = String(body.productCode ?? "").trim();
      const productName = String(body.productName ?? "").trim();
      const unitPrice = Number(String(body.unitPrice ?? "").replace(/,/gu, ""));
      const minQty = 1;
      const price20 = Number(String(body.price20 ?? "").replace(/,/gu, ""));
      const price50 = Number(String(body.price50 ?? "").replace(/,/gu, ""));
      const has20 = Number.isFinite(price20) && price20 >= 0;
      const has50 = Number.isFinite(price50) && price50 >= 0;
      if (!productCode || !productName || !minQty || !Number.isFinite(unitPrice) || unitPrice < 0) return c.text("产品编码、名称、数量下限和单价不能为空", 400);
      const prices: ExtractedPrice[] = [
        { productCode, productName, minQty, maxQty: has20 ? 19 : null, unitPriceMinor: Math.round(unitPrice * 100), currency: "USD", moq: null },
        ...(has20 ? [{ productCode, productName, minQty: 20, maxQty: has50 ? 49 : null, unitPriceMinor: Math.round(price20 * 100), currency: "USD", moq: 20 }] : []),
        ...(has50 ? [{ productCode, productName, minQty: 50, maxQty: null, unitPriceMinor: Math.round(price50 * 100), currency: "USD", moq: 50 }] : []),
      ];
      const sourceDocument = (await listKnowledgeDocuments(db, scope)).find((entry) => entry.id === Number(body.id));
      const batchId = await createPriceReviewBatch(db, `资料审核：${sourceDocument?.title ?? "产品目录"}`, prices);
      return c.redirect(`/admin/products/price-review?id=${batchId}`, 303);
    });
    app.post(`${route}/review/confirm`, async (c) => {
      const body = await c.req.parseBody();
      const documentId = Number(body.id);
      const changed = await confirmDocumentFacts(db, documentId);
      if (changed > 0) options.onKnowledgeChanged?.();
      return c.html(await knowledgePage(scope, title, route, `已确认 ${changed} 条资料字段，客服将只使用已确认字段。`));
    });
    app.post(route, async (c) => {
      const body = await c.req.parseBody();
      const file = body.file instanceof File ? body.file : undefined;
      if (file && file.size > MAX_KNOWLEDGE_UPLOAD_BYTES) {
        return c.html(await knowledgePage(scope, title, route, "", ["文件不能超过 25MB；请拆分文件后再导入。"]), 413);
      }
      let content = String(body.content ?? "").trim();
      let sourceType: KnowledgeSourceType | "manual" = content ? "manual" : "text";
      let extractedPrices: ExtractedPrice[] = [];
      let extractedLinks: import("../domain/documentLinks.js").ExtractedDocumentLink[] = [];
      if (!content && file) {
        const extension = file.name.split(".").pop()?.toLowerCase();
        if (["xlsx", "xls", "csv"].includes(extension ?? "")) {
          const rows = parseWorkbook(Buffer.from(await file.arrayBuffer()), file.name);
          content = rows.map((row) => Object.entries(row.raw).map(([key, value]) => `${key}: ${value}`).join("; ")).join("\n");
          sourceType = "text";
          extractedPrices = extractPricesFromRows(rows);
        } else {
          const buffer = Buffer.from(await file.arrayBuffer());
          const extracted = await extractKnowledgeDocumentText(buffer, file.name);
          content = extracted.content;
          sourceType = extracted.sourceType;
          extractedPrices = extractPricesFromText(content);
          extractedLinks = await extractPdfLinks(buffer, file.name);
        }
      }
      try {
        if (scope === "product" && extractedPrices.length > 0) {
          return c.html(await knowledgePage(scope, title, route, "", ["检测到价格表内容。价格 PDF 不可进入知识库，请使用“PDF 价格表导入”。"]), 400);
        }
        const documentTitle = String(body.title ?? "");
        const documentId = await importKnowledgeDocument(db, { scope, title: documentTitle, content });
        const analysis = analyzeDocument(documentTitle, content);
        await saveDocumentAnalysis(db, documentId, file?.name, analysis, sourceType);
        await saveDocumentLinks(db, documentId, extractedLinks);
        let indexingNotice = "";
        if (options.knowledgeIndex) {
          try {
            await options.knowledgeIndex.indexDocument(documentId);
          } catch (error) {
            // The document remains searchable via lexical recall.
            await options.knowledgeIndex.queue.enqueue(documentId, error instanceof Error ? error.message : String(error));
            indexingNotice = "资料已保存，语义整理将在连接恢复后自动完成。";
          }
        }
        options.onKnowledgeChanged?.();
        const analysisNotice = analysis.extractionStatus === "ready"
          ? analysis.summary
          : `${analysis.summary} 此资料不会用于需要精确核验的价格或检测结果，直到审核确认。`;
        return c.html(await knowledgePage(scope, title, route, indexingNotice || analysisNotice));
      } catch (error) {
        return c.html(await knowledgePage(scope, title, route, "", [error instanceof Error ? error.message : "导入失败"]), 400);
      }
    });
    app.post(`${route}/status`, async (c) => {
      const body = await c.req.parseBody();
      await setKnowledgeDocumentStatus(db, Number(body.id), body.status === "disabled" ? "disabled" : "active");
      options.onKnowledgeChanged?.();
      return c.redirect(route, 302);
    });
    app.post(`${route}/delete`, async (c) => {
      const body = await c.req.parseBody();
      const id = Number(body.id);
      if (Number.isInteger(id) && id > 0 && (await listKnowledgeDocuments(db, scope)).some((entry) => entry.id === id)) {
        await deleteKnowledgeDocument(db, id, options.knowledgeIndex?.semanticIndex);
        options.onKnowledgeChanged?.();
      }
      return c.redirect(route, 302);
    });
    app.post(`${route}/review/link`, async (c) => {
      const body = await c.req.parseBody();
      const id = Number(body.id);
      await updateDocumentLink(db, id, { url: String(body.url ?? ""), productCode: String(body.productCode ?? ""), productName: String(body.productName ?? ""), specification: String(body.specification ?? ""), status: body.status === "confirmed" ? "confirmed" : "needs_review" });
      options.onKnowledgeChanged?.();
      return c.redirect(`${route}/review?id=${Number(body.documentId)}`, 302);
    });
    app.post(`${route}/review/link/delete`, async (c) => {
      const body = await c.req.parseBody();
      await deleteDocumentLink(db, Number(body.id));
      options.onKnowledgeChanged?.();
      return c.redirect(`${route}/review?id=${Number(body.documentId)}`, 302);
    });
  }

  app.get("/admin/products/import", (c) => c.redirect("/admin/import", 302));

  const priceReviewPage = async (batchId: number, errors: string[] = [], notice = ""): Promise<string> => {
    const batch = await getPriceReviewBatch(db, batchId);
    if (!batch) return layout("待确认报价", "/admin/products/knowledge", errorBox(["未找到该报价批次"]));
    // Match links to products + keep all links for fallback display
    const links: Map<string, string> = new Map();
    const allLinks: Array<{ code: string | null; url: string }> = [];
    if (batch.documentId) {
      const linkRows = (await db.query<{ url: string }>("SELECT url FROM knowledge_document_links WHERE document_id = $1 AND status = 'needs_review'", [batch.documentId])).rows;
      const nameMap = new Map<string, string>();
      for (const c of batch.candidates) {
        if (!nameMap.has(c.productCode)) nameMap.set(c.productCode, (c.productName ?? c.productCode).toLowerCase().replace(/[\s()（）,\-*\/]/g, ""));
      }
      for (const lr of linkRows) {
        allLinks.push({ code: null, url: lr.url });
        const urlLower = lr.url.toLowerCase().replace(/[_-]/g, "");
        for (const [code, name] of nameMap) {
          const search = name.substring(0, Math.min(name.length, 12));
          if (search.length >= 4 && urlLower.includes(search)) { links.set(code, lr.url); break; }
        }
      }
    }
    // Group candidates by product code to show multi-tier prices in one row
    const grouped = new Map<string, typeof batch.candidates>();
    for (const c of batch.candidates) {
      const existing = grouped.get(c.productCode) ?? [];
      existing.push(c);
      grouped.set(c.productCode, existing);
    }
    const rows = [...grouped.entries()].map(([code, candidates]: [string, typeof batch.candidates]) => {
      const first = candidates[0]!;
      // Find prices for each tier
      const base = candidates.find((c) => c.minQty === 1 || (c.minQty <= 19 && (!c.maxQty || c.maxQty <= 19))) ?? candidates[0]!;
      const p20 = candidates.find((c) => c.minQty === 20) ?? null;
      const p50 = candidates.find((c) => c.minQty === 50) ?? null;
      const reportUrl = links.get(code.toUpperCase());
      const reportCell = reportUrl ? `<a class="faq-action edit-action" href="${escapeHtml(reportUrl)}" target="_blank" rel="noreferrer" title="${escapeHtml(reportUrl)}">查看报告</a>` : "-";
      const price20Cell = p20 ? `$${formatMinor(p20.unitPriceMinor)}` : "-";
      const price50Cell = p50 ? `$${formatMinor(p50.unitPriceMinor)}` : "-";
      const id = base.id;
      return `<tr data-id="${id}" data-code="${escapeHtml(code)}" data-name="${escapeHtml(first.productName ?? "")}" data-spec="${escapeHtml(first.specification ?? "")}" data-price="${base.unitPriceMinor}" data-currency="${escapeHtml(base.currency)}">
      <td><code>${escapeHtml(code)}</code></td>
      <td>${escapeHtml(first.productName ?? "-")}</td>
      <td>${escapeHtml(first.specification ?? "-")}</td>
      <td>$${formatMinor(base.unitPriceMinor)} ${escapeHtml(base.currency)}</td>
      <td>${price20Cell} / ${price50Cell}</td>
      <td>${reportCell}</td>
      <td><div class="faq-actions">
        <button class="faq-action edit-action" onclick="openModal(this)">修改</button>
        <form method="post" action="/admin/products/price-review/delete" style="display:inline">
          <input type="hidden" name="id" value="${id}">
          <input type="hidden" name="batchId" value="${batchId}">
          <button class="faq-action delete-action" type="submit">删除</button>
        </form>
      </div></td>
    </tr>`;
    });

    return layout("待确认报价", "/admin/products/knowledge", `${errorBox(errors)}${okBox(notice)}<style>.modal-overlay{display:none;position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,.4);z-index:100;align-items:center;justify-content:center}.modal-overlay.show{display:flex}.modal-card{background:#fff;border-radius:8px;padding:24px;min-width:420px;max-width:560px;box-shadow:0 8px 30px rgba(0,0,0,.15)}.modal-card h3{margin:0 0 16px}.modal-card label{display:block;font-size:13px;color:#475569;margin:10px 0 4px}.modal-card input,.modal-card select{width:100%;padding:7px 9px;border:1px solid #cbd5e1;border-radius:6px;font:inherit;font-size:14px}.modal-actions{display:flex;gap:10px;margin-top:18px;padding-top:14px;border-top:1px solid #e2e8f0}.modal-actions button{margin:0}</style>
      <div class="card">
        <p>文件：<code>${escapeHtml(batch.filename)}</code></p>
        <p class="hint">检查识别结果，可以修改或删除每行。确认发布后自动创建商品并写入价格规则引擎。</p>
        <div style="overflow-x:auto"><table>
          <tr><th>Cat.</th><th>Product name</th><th>Specification</th><th>Price/USD</th><th>20+ Kit / 50+ Kit</th><th>Test report</th><th>操作</th></tr>
          ${rows || '<tr><td colspan="7" class="empty">没有识别到价格数据。</td></tr>'}
        </table></div>
      </div>
      ${batch.status === "pending" ? `<form method="post" action="/admin/products/price-review/confirm"><input type="hidden" name="id" value="${batch.id}"><button type="submit">确认并发布为当前价格</button></form>` : ""}
      ${allLinks.length > 0 ? `<div class="card"><h2>PDF 检测报告链接 (${allLinks.length})</h2><p class="hint">以下是从 PDF 中提取的全部检测报告链接。</p><div style="max-height:200px;overflow-y:auto;font-size:12px">${allLinks.map((l) => `<div><a href="${escapeHtml(l.url)}" target="_blank" rel="noreferrer">${escapeHtml(l.url.substring(0, 100))}</a></div>`).join("")}</div></div>` : ""}
      <div id="editModal" class="modal-overlay">
        <div class="modal-card">
          <h3>修改价格行</h3>
          <form method="post" action="/admin/products/price-review/edit">
            <input type="hidden" name="id" id="edit-id">
            <input type="hidden" name="batchId" value="${batchId}">
            <label>产品编码</label><input name="productCode" id="edit-code" required>
            <label>产品名称</label><input name="productName" id="edit-name" placeholder="留空则用编码作为名称">
            <label>规格</label><input name="specification" id="edit-spec" placeholder="例如 5mg*10vials">
            <label>单价(美元)</label><input name="unitPriceMinor" id="edit-price" type="number" step="0.01" required>
            <label>币种</label><select name="currency" id="edit-currency"><option value="USD">USD</option><option value="CNY">CNY</option><option value="EUR">EUR</option></select>
            <div class="modal-actions">
              <button type="submit">保存</button>
              <button type="button" class="secondary" onclick="closeModal()">取消</button>
            </div>
          </form>
        </div>
      </div>
      <script>
        var modal=document.getElementById("editModal");
        function openModal(btn){var row=btn.closest("tr");if(!row)return;
          var d=row.dataset;
          document.getElementById("edit-id").value=d.id;
          document.getElementById("edit-code").value=d.code;
          document.getElementById("edit-name").value=d.name;
          document.getElementById("edit-spec").value=d.spec;
          document.getElementById("edit-price").value=(parseInt(d.price)/100).toFixed(2);
          document.getElementById("edit-currency").value=d.currency;
          modal.classList.add("show");}
        function closeModal(){modal.classList.remove("show");}
        modal.addEventListener("click",function(e){if(e.target===modal)closeModal();});
      </script>`);
  };
  app.get("/admin/products/price-review/by-document", async (c) => {
    const docId = Number(c.req.query("docId"));
    const batch = (await db.query<{ id: number }>("SELECT id FROM price_review_batches WHERE document_id = $1 ORDER BY id DESC LIMIT 1", [docId])).rows[0];
    if (batch) return c.redirect(`/admin/products/price-review?id=${batch.id}`, 302);
    return c.redirect("/admin/products/knowledge", 302);
  });
  app.get("/admin/products/price-review", async (c) => c.html(await priceReviewPage(Number(c.req.query("id")))));
  app.post("/admin/products/price-review/confirm", async (c) => {
    const body = await c.req.parseBody();
    const id = Number(body.id);
    const result = await applyPriceReviewBatch(db, id);
    if (result.ok) await onCatalogChanged?.();
    return c.html(await (result.ok ? priceReviewPage(id, [], "报价规则已启用，下一条客户询价会使用新价格。") : priceReviewPage(id, result.errors)));
  });
  app.post("/admin/products/price-review/edit", async (c) => {
    const body = await c.req.parseBody();
    const id = Number(body.id);
    const batchId = Number(body.batchId);
    const input: Parameters<typeof updatePriceReviewCandidate>[2] = {
      productCode: String(body.productCode ?? "").trim(),
      unitPriceMinor: Math.round(Number(body.unitPriceMinor)),
      currency: String(body.currency ?? "USD"),
    };
    const name = String(body.productName ?? "").trim();
    if (name) input.productName = name;
    const spec = String(body.specification ?? "").trim();
    if (spec) input.specification = spec;
    await updatePriceReviewCandidate(db, id, input);
    return c.redirect(`/admin/products/price-review?id=${batchId}`, 302);
  });
  app.post("/admin/products/price-review/delete", async (c) => {
    const body = await c.req.parseBody();
    const id = Number(body.id);
    const batchId = Number(body.batchId);
    await deletePriceReviewCandidate(db, id);
    return c.redirect(`/admin/products/price-review?id=${batchId}`, 302);
  });

  // Price PDFs have a dedicated structured pipeline and never touch knowledge_documents.
  app.get("/admin/products/price-pdf", (c) => c.html(layout("PDF 价格表导入", "/admin/products/price-pdf", `<div class="card"><form method="post" action="/admin/products/price-pdf" enctype="multipart/form-data"><label>价格表 PDF</label><input type="file" name="file" accept="application/pdf,.pdf" required><button type="submit">解析为价格草稿</button></form><p class="hint">原生 PDF 使用 pdfplumber 与 pikepdf；扫描件仅使用 PaddleOCR 兜底，必须逐行审核后才能发布。</p></div>`)));
  app.post("/admin/products/price-pdf", async (c) => {
    const body = await c.req.parseBody();
    if (!(body.file instanceof File)) return c.html(layout("PDF 价格表导入", "/admin/products/price-pdf", errorBox(["请选择 PDF 文件"])), 400);
    try {
      const result = await importPricePdf(db, body.file);
      return c.redirect(`/admin/products/price-pdf/review?id=${result.versionId}${result.errors.length ? "&notice=review" : "&notice=imported"}`, 303);
    } catch (error) {
      return c.html(layout("PDF 价格表导入", "/admin/products/price-pdf", errorBox([error instanceof Error ? error.message : "PDF 解析失败"])), 400);
    }
  });
  app.post("/admin/products/price-pdf/reparse", async (c) => {
    const body = await c.req.parseBody();
    try {
      const result = await reparseStoredPricePdf(db, Number(body.id));
      return c.redirect(`/admin/products/price-pdf/review?id=${result.versionId}${result.errors.length ? "&notice=review" : ""}`, 303);
    } catch (error) {
      return c.html(layout("PDF 价格表导入", "/admin/products/price-pdf", errorBox([error instanceof Error ? error.message : "PDF 重新解析失败"])), 400);
    }
  });
  app.get("/admin/products/price-pdf/review", async (c) => {
    const id = Number(c.req.query("id"));
    const version = (await db.query<{ id: number; status: string; parserType: string; validationErrors: string }>("SELECT id, status, parser_type AS \"parserType\", validation_errors AS \"validationErrors\" FROM price_versions WHERE id = $1", [id])).rows[0];
    if (!version) return c.text("Price version not found", 404);
    const rows = (await db.query<{ id: number; sku: string; productName: string; specification: string; priceUsdMinor: number; price20: number | null; price50: number | null; report: string | null; sourcePage: number; sourceRowIndex: number }>("SELECT id, sku, product_name AS \"productName\", specification, price_usd_minor AS \"priceUsdMinor\", price_tier_20_minor AS price20, price_tier_50_minor AS price50, test_report_url AS report, source_page AS \"sourcePage\", source_row_index AS \"sourceRowIndex\" FROM price_version_items WHERE price_version_id = $1 ORDER BY source_page, source_row_index, id", [id])).rows;
    const reviewGroups = rows.reduce((groups, row) => {
      const group = groups.get(row.productName) ?? [];
      group.push(row);
      groups.set(row.productName, group);
      return groups;
    }, new Map<string, typeof rows>());
    const groupedRows = [...reviewGroups.values()].flat();
    const dialogs: string[] = [];
    const table = groupedRows.map((row, index, all) => {
      const dialogId = `edit-price-${row.id}`;
      const sameNameRows = reviewGroups.get(row.productName) ?? [];
      const firstSameNameIndex = all.indexOf(sameNameRows[0]!);
      const productCell = index === firstSameNameIndex
        ? `<td class="price-product product-name-group" rowspan="${sameNameRows.length}"><div>${multilineHtml(row.productName)}</div></td>`
        : "";
      dialogs.push(`<dialog id="${dialogId}"><form method="post" action="/admin/products/price-pdf/edit"><div class="dialog-body"><h3>编辑 ${escapeHtml(row.sku)}</h3><input type="hidden" name="id" value="${row.id}"><input type="hidden" name="versionId" value="${id}"><label>SKU</label><input name="sku" value="${escapeHtml(row.sku)}" required><label>产品名称</label><textarea name="productName" required>${escapeHtml(row.productName)}</textarea><label>规格</label><textarea name="specification" required>${escapeHtml(row.specification)}</textarea><label>Price/USD（美元）</label><input name="priceUsd" type="number" step="0.01" min="0.01" value="${(row.priceUsdMinor / 100).toFixed(2)}" required><label>20+（美元，未提供可留空）</label><input name="price20" type="number" step="0.01" min="0.01" value="${row.price20 === null ? "" : (row.price20 / 100).toFixed(2)}"><label>50+（美元，未提供可留空）</label><input name="price50" type="number" step="0.01" min="0.01" value="${row.price50 === null ? "" : (row.price50 / 100).toFixed(2)}"><label>报告链接（没有就留空）</label><input name="report" type="url" value="${escapeHtml(row.report ?? "")}"><div class="price-actions"><button type="submit">保存</button><button type="button" class="secondary" onclick="this.closest('dialog').close()">取消</button></div></div></form></dialog>`);
      const rowActions = version.status === "published" ? '<span class="status muted">只读</span>' : `<div class="price-actions"><button type="button" class="secondary" onclick="document.getElementById('${dialogId}').showModal()">编辑</button><form method="post" action="/admin/products/price-pdf/delete" onsubmit="return confirm('确定删除这条记录吗？')"><input type="hidden" name="id" value="${row.id}"><input type="hidden" name="versionId" value="${id}"><button type="submit" class="danger">删除</button></form></div>`;
      return `<tr id="price-row-${row.id}"><td><code>${escapeHtml(row.sku)}</code></td>${productCell}<td class="price-spec">${multilineHtml(row.specification)}</td><td>$${formatMinor(row.priceUsdMinor)}</td><td>${row.price20 === null ? "-" : `$${formatMinor(row.price20)}`} / ${row.price50 === null ? "-" : `$${formatMinor(row.price50)}`}</td><td>${row.report ? `<a href="${escapeHtml(row.report)}" target="_blank" rel="noreferrer">报告</a>` : "-"}</td><td>${row.sourcePage}</td><td>${rowActions}</td></tr>`;
    }).join("");
    const issues = await getPriceVersionValidationIssues(db, id);
    const changedDiffs = (await getPriceVersionDiff(db, id)).filter((diff) => diff.kind === "conflict");
    const formatChangeValue = (value: { productName: string; priceUsdMinor: number; priceTier20Minor: number | null; priceTier50Minor: number | null; testReportUrl: string | null } | undefined): string => {
      if (!value) return "-";
      return `${value.productName} | Price $${formatMinor(value.priceUsdMinor)} | 20+ ${value.priceTier20Minor === null ? "-" : `$${formatMinor(value.priceTier20Minor)}`} | 50+ ${value.priceTier50Minor === null ? "-" : `$${formatMinor(value.priceTier50Minor)}`} | 报告 ${value.testReportUrl ? "有" : "无"}`;
    };
    const changeConfirmDialog = changedDiffs.length
      ? `<dialog id="price-publish-confirm"><div class="dialog-body"><h3>确认覆盖已有价格</h3><p class="hint">以下 SKU 已存在，发布后会用新识别结果覆盖当前产品和报价。请再次确认。</p><div class="change-lines">${changedDiffs.map((diff) => `<div class="change-line"><div class="change-title"><code>${escapeHtml(diff.sku)}</code><span>${escapeHtml(diff.specification)}</span></div><div class="change-values"><div><strong>当前</strong><span>${escapeHtml(formatChangeValue(diff.oldValue))}</span></div><div><strong>发布后</strong><span>${escapeHtml(formatChangeValue(diff.newValue))}</span></div></div></div>`).join("")}</div><div class="price-actions" style="justify-content:flex-end;margin-top:16px"><button type="button" class="secondary" onclick="this.closest('dialog').close()">返回审核</button><button type="button" onclick="confirmPricePublishNow()">确认覆盖并发布</button></div></div></dialog>`
      : "";
    const byRow = new Map(rows.map((row) => [`${row.sku}|${row.sourcePage}|${row.sourceRowIndex}`, row.id]));
    const issueBox = issues.length ? `<div class="error">${issues.map((issue) => `<div class="error-line"><span>${escapeHtml(formatPriceValidationIssue(issue))}</span><button type="button" class="error-jump" onclick="focusPriceRow(${byRow.get(`${issue.sku}|${issue.sourcePage}|${issue.sourceRowIndex}`) ?? 0})">定位</button></div>`).join("")}</div>` : "";
    const script = `<script>function focusPriceRow(id){const row=document.getElementById('price-row-'+id);if(!row)return;row.scrollIntoView({behavior:'smooth',block:'center'});row.classList.remove('price-row-alert');void row.offsetWidth;row.classList.add('price-row-alert');}function reviewPricePublish(event){const confirmed=document.getElementById('price-publish-confirmed');if(confirmed&&confirmed.value==='1')return true;const dialog=document.getElementById('price-publish-confirm');if(!dialog)return true;event.preventDefault();dialog.showModal();return false;}function confirmPricePublishNow(){const confirmed=document.getElementById('price-publish-confirmed');const form=document.getElementById('price-publish-form');if(confirmed&&form){confirmed.value='1';form.requestSubmit();}}</script>`;
    const statusLabels: Record<string, string> = { draft: "草稿", needs_review: "待修复", published: "已发布", superseded: "已被替代", rejected: "已拒绝" };
    const notice = c.req.query("notice") === "published"
      ? okBox(`版本 ${id} 已发布，产品列表、价格规则和客服报价已同步更新。`)
      : c.req.query("notice") === "imported"
        ? okBox(`价格表已导入为草稿，共识别 ${rows.length} 条记录。请审核后再发布。`)
        : "";
    const actions = version.status === "published"
      ? `<div class="review-actions"><span class="status success">已发布</span><form method="post" action="/admin/products/price-pdf/reparse"><input type="hidden" name="id" value="${id}"><button type="submit" class="secondary">重新解析为草稿</button></form><a class="cancel-link" href="/admin/import">返回统一资料导入</a></div>`
      : rows.length ? `<div class="review-actions"><form id="price-publish-form" method="post" action="/admin/products/price-pdf/publish" onsubmit="return reviewPricePublish(event)"><input type="hidden" name="id" value="${id}"><input type="hidden" id="price-publish-confirmed" value="0"><button type="submit">人工确认并发布</button></form><form method="post" action="/admin/products/price-pdf/cancel" onsubmit="return confirm('取消审核将删除本次价格草稿，确定继续吗？')"><input type="hidden" name="id" value="${id}"><button type="submit" class="secondary">取消审核</button></form></div>` : `<div class="review-actions"><form method="post" action="/admin/products/price-pdf/cancel" onsubmit="return confirm('取消审核将删除本次价格草稿，确定继续吗？')"><input type="hidden" name="id" value="${id}"><button type="submit" class="secondary">取消审核</button></form></div>`;
    return c.html(layout("审核 PDF 价格表", "/admin/products/price-pdf", `${notice}${issueBox}<style>.change-lines{border-top:1px solid #e2e8f0;margin-top:12px}.change-line{padding:12px 0;border-bottom:1px solid #e2e8f0}.change-title{display:flex;align-items:center;gap:10px;margin-bottom:8px}.change-title span{color:#64748b;font-size:13px}.change-values{display:grid;grid-template-columns:1fr 1fr;gap:12px}.change-values div{border-left:3px solid #cbd5e1;padding-left:10px}.change-values div:last-child{border-left-color:#2563eb}.change-values strong{display:block;font-size:12px;color:#475569;margin-bottom:3px}.change-values span{display:block;font-size:13px;line-height:1.45;overflow-wrap:anywhere}@media (max-width:760px){.change-values{grid-template-columns:1fr}}</style><div class="card"><div class="product-edit-heading" style="padding:0 0 14px"><p style="margin:0">版本 ${id} · ${escapeHtml(version.parserType)} · 状态：<span class="status ${version.status === "published" ? "success" : version.status === "needs_review" ? "warn" : "muted"}">${escapeHtml(statusLabels[version.status] ?? version.status)}</span></p></div><table class="price-review-table"><tr><th>SKU</th><th>产品</th><th>规格</th><th>Price/USD</th><th>20+ / 50+</th><th>报告</th><th>页码</th><th>操作</th></tr>${table || '<tr><td colspan="8" class="empty">未识别到可审核结构化行。</td></tr>'}</table></div>${dialogs.join("")}${actions}${changeConfirmDialog}${script}`));
  });
  app.post("/admin/products/price-pdf/edit", async (c) => {
    const body = await c.req.parseBody();
    const id = Number(body.id);
    const versionId = Number(body.versionId);
    const version = (await db.query<{ status: string }>("SELECT status FROM price_versions WHERE id = $1", [versionId])).rows[0];
    if (version?.status === "published") {
      return c.html(layout("审核 PDF 价格表", "/admin/products/price-pdf", errorBox(["已发布版本不可直接修改；请重新导入并审核新版本。"])), 409);
    }
    const report = String(body.report ?? "").trim();
    const sku = normalizePriceVersionSku(String(body.sku ?? ""));
    const productName = String(body.productName ?? "").trim();
    const existingRow = (await db.query<{ productName: string }>("SELECT product_name AS \"productName\" FROM price_version_items WHERE id = $1 AND price_version_id = $2", [id, versionId])).rows[0];
    const parsePrice = (key: string): number | null => {
      const value = String(body[key] ?? "").trim();
      return value ? Math.round(Number(value) * 100) : null;
    };
    const prices = ["priceUsd", "price20", "price50"].map(parsePrice);
    const errors = [
      !Number.isInteger(id) || id <= 0 ? "编辑记录 ID 无效。" : "",
      !Number.isInteger(versionId) || versionId <= 0 ? "价格版本 ID 无效。" : "",
      !sku ? "SKU 不能为空。" : "",
      !productName ? "产品名称不能为空。" : "",
      !Number.isInteger(prices[0]) || prices[0]! <= 0 ? "USD 价格必须是正数。" : "",
      ...prices.slice(1).map((value, index) => value !== null && (!Number.isInteger(value) || value <= 0) ? `第 ${index + 2} 个价格必须是正数或留空。` : ""),
      report && !/^https?:\/\//iu.test(report) ? "报告链接必须是 HTTP(S) 地址；没有链接请留空。" : "",
    ].filter(Boolean);
    if (errors.length) return c.html(layout("审核 PDF 价格表", "/admin/products/price-pdf", errorBox(errors)), 400);
    await db.withTransaction(async (client) => {
      if (existingRow && existingRow.productName !== productName) {
        await client.query("UPDATE price_version_items SET product_name = $1 WHERE price_version_id = $2 AND product_name = $3",
          [productName, versionId, existingRow.productName]);
      }
      await client.query("UPDATE price_version_items SET sku = $1, product_name = $2, specification = $3, price_usd_minor = $4, price_tier_20_minor = $5, price_tier_50_minor = $6, test_report_url = $7 WHERE id = $8 AND price_version_id = $9",
        [sku, productName, String(body.specification ?? "").trim(), prices[0], prices[1], prices[2], report || null, id, versionId]);
    });
    await refreshPriceVersionValidation(db, versionId);
    return c.redirect(`/admin/products/price-pdf/review?id=${versionId}`, 303);
  });
  app.post("/admin/products/price-pdf/delete", async (c) => {
    const body = await c.req.parseBody();
    const id = Number(body.id);
    const versionId = Number(body.versionId);
    const version = (await db.query<{ status: string }>("SELECT status FROM price_versions WHERE id = $1", [versionId])).rows[0];
    if (version?.status === "published") {
      return c.html(layout("审核 PDF 价格表", "/admin/products/price-pdf", errorBox(["已发布版本不可直接删除记录；请重新导入并审核新版本。"])), 409);
    }
    await db.query("DELETE FROM price_version_items WHERE id = $1 AND price_version_id = $2", [id, versionId]);
    await refreshPriceVersionValidation(db, versionId);
    return c.redirect(`/admin/products/price-pdf/review?id=${versionId}`, 303);
  });
  app.post("/admin/products/price-pdf/publish", async (c) => {
    const body = await c.req.parseBody();
    const id = Number(body.id);
    const result = await publishPriceVersion(db, id);
    if (result.ok) await onCatalogChanged?.();
    return c.redirect(`${result.ok ? "/admin/products" : `/admin/products/price-pdf/review?id=${id}&notice=review`}${result.ok ? "?notice=published" : ""}`, 303);
  });
  app.post("/admin/products/price-pdf/cancel", async (c) => {
    const id = Number((await c.req.parseBody()).id);
    await discardPricePdfDraft(db, id);
    return c.redirect("/admin/import", 303);
  });

  // The old Excel-only entry is retained as a redirect so every file starts
  // from the same classifier and audit path at /admin/import.
  app.get("/admin/products/excel-import", (c) => c.redirect("/admin/import", 302));
  app.post("/admin/products/excel-import", (c) => c.redirect("/admin/import", 303));

  if (chat) {
    app.route("/", createChatRoutes(chat, modelLabel));
  }

  /* Legacy Excel-only import routes retained below for history. The unified
     route above owns /admin/import and handles Excel/CSV as well. */
  /*
  // ── 批量导入 ───────────────────────────────────────────────
  app.get("/admin/import", (c) =>
    c.html(
      layout(
        "批量导入",
        "/admin/import",
        `<div class="card">
          <form method="post" action="/admin/import" enctype="multipart/form-data">
            <label>选择 Excel(.xlsx)或 CSV 文件</label>
            <input type="file" name="file" accept=".xlsx,.xls,.csv" required>
            <button type="submit">开始导入</button>
          </form>
          <div class="hint" style="margin-top:16px">
            表头(中英文均可):产品编码、产品名称、描述、规格、图片链接、数量下限、数量上限、单价、币种、起订量<br>
            一行是一个价格档位;同一产品编码的多行会合并成该产品的阶梯价。<br>
            单价按「元」填写。数量上限留空表示不封顶。<br>
            按产品编码更新:同一份文件重复导入不会产生重复记录。
          </div>
        </div>`,
      ),
    ),
  );

  app.post("/admin/import", async (c) => {
    const body = await c.req.parseBody();
    const file = body.file;
    if (!(file instanceof File)) {
      return c.html(
        layout("批量导入", "/admin/import", errorBox(["请选择要导入的文件"])),
        400,
      );
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const rows = parseWorkbook(buffer, file.name);
    const report = await importProductRows(db, rows, file.name);
    if (report.okRows > 0) await onCatalogChanged?.();

    const errorRows = report.errors
      .map((e) => `<tr><td>第 ${e.rowNumber} 行</td><td>${escapeHtml(e.message)}</td></tr>`)
      .join("");

    return c.html(
      layout(
        "导入报告",
        "/admin/import",
        `<div class="card">
          <p>文件:<code>${escapeHtml(report.filename)}</code></p>
          <p>共 ${report.totalRows} 行,成功 <strong>${report.okRows}</strong> 行,失败 <strong>${report.failedRows}</strong> 行。</p>
        </div>
        ${
          report.errors.length > 0
            ? `<div class="card"><h2>失败明细</h2><table>
                 <tr><th>行号</th><th>原因</th></tr>${errorRows}
               </table></div>`
            : '<div class="ok">全部导入成功。</div>'
        }
        <a href="/admin/import">继续导入</a>`,
      ),
    );
  });

  */
  return app;
}
