/**
 * 管理后台(SPEC FR5.6 / FR4 / AC8 / AC10)。
 *
 * 范围严格按 SPEC A4「最小可用」:CRUD + 表格导入 + 转人工列表 + 设置。
 * 不做多角色权限、审批流、数据报表(那些在 §4.2 范围外)。
 *
 * FR4 即时生效:所有写入直接落库,读取方每次查库,没有缓存层要失效。
 */
import { Hono } from "hono";
import { basicAuth } from "hono/basic-auth";
import type { Db } from "../db/client.js";
import { formatMinor, type PriceRule } from "../domain/quote.js";
import {
  getPriceRules,
  getProductByCode,
  listProducts,
  upsertProduct,
} from "../domain/products.js";
import { countFaqs, deleteFaq, listFaqs, upsertFaq } from "../domain/faqs.js";
import {
  importKnowledgeDocument,
  listKnowledgeDocuments,
  setKnowledgeDocumentStatus,
  enqueueDocumentIndex,
  listIndexQueue,
  clearIndexQueueEntry,
  type KnowledgeScope,
  type IndexQueueEntry,
} from "../domain/knowledge.js";
import type { SemanticIndex } from "../domain/semanticIndex.js";
import { listEscalations, markEscalationHandled } from "../domain/escalations.js";
import { getAllSettings, setSetting, type SettingKey } from "../domain/settings.js";
import { importProductRows, parseWorkbook } from "./import.js";
import { extractDocumentText, extractPdfLinks, extractPricesFromRows, extractPricesFromText } from "./documentImport.js";
import { deleteDocumentLink, listDocumentLinksForReview, saveDocumentLinks, updateDocumentLink } from "../domain/documentLinks.js";
import { applyPriceReviewBatch, createPriceReviewBatch, getPriceReviewBatch, updatePriceReviewCandidate, deletePriceReviewCandidate } from "../domain/priceReview.js";
import type { ExtractedPrice } from "../domain/priceReview.js";
import { analyzeDocument, confirmDocumentFacts, getDocumentAnalysis, listDocumentFactsForReview, saveDocumentAnalysis } from "../domain/documentFacts.js";
import { errorBox, escapeHtml, layout, okBox } from "./views.js";
import { createChatRoutes, type ChatBackend } from "./chat.js";

export interface AdminOptions {
  db: Db;
  password: string;
  username?: string;
  /** 调试对话后端;不传则不挂载 /admin/chat */
  chat?: ChatBackend;
  /** 显示在调试页上的模型标识 */
  modelLabel?: string;
  onSettingsUpdated?(): void;
  knowledgeIndex?: {
    semanticIndex: SemanticIndex;
    indexDocument(documentId: number): Promise<void>;
    queue: {
      list(): Map<number, IndexQueueEntry>;
      enqueue(documentId: number, error?: string): void;
      clear(documentId: number): void;
    };
  };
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

export function createAdminApp(options: AdminOptions): Hono {
  const { db, password, username = "admin", chat, modelLabel = "未配置", onSettingsUpdated } = options;
  const app = new Hono();

  app.use("/admin/*", basicAuth({ username, password }));

  // 方便直接输域名进来:/ 与 /admin 都落到产品页
  app.get("/", (c) => c.redirect("/admin/products", 302));
  app.get("/admin", (c) => c.redirect("/admin/products", 302));

  // 浏览器会自动请求 favicon,不给就在控制台留一条 404
  app.get("/favicon.ico", (c) => c.body(null, 204));

  // ── 产品与价格 ─────────────────────────────────────────────
  const productsPage = (errors: string[] = [], notice = ""): string => {
    const rows = listProducts(db)
      .map((p) => {
        const rules = getPriceRules(db, p.id);
        const priceCell =
          rules.length === 0
            ? '<span class="empty">暂无价格</span>'
            : rules
                .map(
                  (r) =>
                    `${r.minQty}–${r.maxQty ?? "不封顶"}:${formatMinor(r.unitPriceMinor)} ${escapeHtml(r.currency)}`,
                )
                .join("<br>");
        return `<tr>
          <td><code>${escapeHtml(p.code)}</code></td>
          <td>${escapeHtml(p.name)}<div class="hint">${escapeHtml(p.spec ?? "")}</div></td>
          <td>${priceCell}</td>
          <td><div class="product-actions">
            <a class="faq-action edit-action" href="/admin/products/edit?code=${encodeURIComponent(p.code)}">编辑</a>
            <form method="post" action="/admin/products/delete">
              <input type="hidden" name="code" value="${escapeHtml(p.code)}">
              <button class="faq-action delete-action" type="submit">删除</button>
            </form>
          </div></td>
        </tr>`;
      })
      .join("");

    return layout(
      "产品与价格",
      "/admin/products",
      `${errorBox(errors)}${okBox(notice)}
      <div class="card">
        <table>
          <tr><th>编码</th><th>名称 / 规格</th><th>价格档位</th><th></th></tr>
          ${rows || '<tr><td colspan="4" class="empty">还没有产品,用下面的表单或批量导入添加。</td></tr>'}
        </table>
      </div>
      <div class="card">
        <h2>新增 / 修改产品</h2>
        <form method="post" action="/admin/products">
          <label>产品编码(已存在则更新)</label><input name="code" required>
          <label>产品名称</label><input name="name" required>
          <label>描述</label><input name="description">
          <label>规格</label><input name="spec">
          <label>图片链接</label><input name="imageUrl">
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

  app.get("/admin/products", (c) => c.html(productsPage()));

  app.get("/admin/products/edit", (c) => {
    const code = c.req.query("code") ?? "";
    const product = getProductByCode(db, code);
    if (!product) return c.text("Product not found", 404);

    const rules = rulesToText(getPriceRules(db, product.id));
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
      return c.html(productsPage(parsed.errors), 400);
    }

    const result = upsertProduct(db, {
      code: String(body.code ?? ""),
      name: String(body.name ?? ""),
      description: String(body.description ?? "") || null,
      spec: String(body.spec ?? "") || null,
      imageUrl: String(body.imageUrl ?? "") || null,
      priceRules: parsed.rules,
    });
    if (!result.ok) {
      return c.html(productsPage(result.errors), 400);
    }
    return c.redirect("/admin/products", 302);
  });

  app.post("/admin/products/delete", async (c) => {
    const body = await c.req.parseBody();
    const product = getProductByCode(db, String(body.code ?? ""));
    if (product) {
      db.prepare("DELETE FROM products WHERE id = ?").run(product.id);
    }
    return c.redirect("/admin/products", 302);
  });

  // ── FAQ ────────────────────────────────────────────────────
  const faqsPage = (errors: string[] = [], page = 1, editingFaq?: ReturnType<typeof listFaqs>[number]): string => {
    const pageSize = 8;
    const total = countFaqs(db);
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const currentPage = Math.min(Math.max(1, page), pageCount);
    const rows = listFaqs(db, { limit: pageSize, offset: (currentPage - 1) * pageSize })
      .map(
        (f) => `<tr${editingFaq?.id === f.id ? ' class="selected-row"' : ""}>
          <td>${escapeHtml(f.question)}</td>
          <td class="faq-answer-cell">${escapeHtml(f.answer)}</td>
          <td><div class="faq-actions">
            <a class="faq-action edit-action" href="/admin/faqs?edit=${f.id}&page=${currentPage}">编辑</a>
            <form method="post" action="/admin/faqs/delete">
              <input type="hidden" name="id" value="${f.id}">
              <button class="faq-action delete-action" type="submit">删除</button>
            </form>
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
      <div class="faq-layout">
      <section class="card faq-panel faq-list-panel"><div class="faq-panel-heading"><h2>问题列表</h2><span class="faq-total">共 ${total} 条</span></div><div class="table-scroll"><table>
        <tr><th>问题</th><th>标准答案</th><th></th></tr>
        ${rows || '<tr><td colspan="3" class="empty">还没有常见问题。</td></tr>'}
      </table></div>${pagination}</section>
      <section class="card faq-panel faq-editor-panel">
        ${editor}
        <form method="post" action="/admin/faqs">
          ${editingFaq ? `<input type="hidden" name="id" value="${editingFaq.id}">` : ""}
          <label>问题</label><input name="question" value="${editingFaq ? escapeHtml(editingFaq.question) : ""}" required>
          <label>标准答案</label><textarea name="answer" required>${editingFaq ? escapeHtml(editingFaq.answer) : ""}</textarea>
          <div class="hint">机器人命中时会以这里的答案为准转述,并按客户语言改写措辞,但不会改变其中的事实与数字。</div>
          <button type="submit">${editingFaq ? "保存修改" : "保存问题"}</button>
          ${editingFaq ? '<a class="cancel-link" href="/admin/faqs">取消编辑</a>' : ""}
        </form>
      </section></div>`,
    );
  };

  app.get("/admin/faqs", (c) => {
    const page = Number(c.req.query("page") ?? "1");
    const editId = Number(c.req.query("edit") ?? "");
    const editingFaq = Number.isInteger(editId) && editId > 0 ? listFaqs(db).find((item) => item.id === editId) : undefined;
    return c.html(faqsPage([], Number.isFinite(page) ? page : 1, editingFaq));
  });

  app.get("/admin/faqs/edit", (c) => {
    const id = Number(c.req.query("id"));
    const faq = listFaqs(db).find((item) => item.id === id);
    if (!faq) return c.text("FAQ not found", 404);

    return c.redirect(`/admin/faqs?edit=${faq.id}`, 302);
  });

  app.post("/admin/faqs", async (c) => {
    const body = await c.req.parseBody();
    const question = String(body.question ?? "").trim();
    const answer = String(body.answer ?? "").trim();
    if (!question || !answer) {
      return c.html(faqsPage(["问题与答案都不能为空"]), 400);
    }
    const rawId = String(body.id ?? "").trim();
    const id = rawId === "" ? undefined : Number(rawId);
    if (id !== undefined && (!Number.isInteger(id) || id <= 0)) {
      return c.html(faqsPage(["FAQ ID 无效"]), 400);
    }
    upsertFaq(db, { ...(id === undefined ? {} : { id }), question, answer });
    return c.redirect("/admin/faqs", 302);
  });

  app.post("/admin/faqs/delete", async (c) => {
    const body = await c.req.parseBody();
    deleteFaq(db, Number(body.id));
    return c.redirect("/admin/faqs", 302);
  });

  // ── 转人工 ─────────────────────────────────────────────────
  app.get("/admin/escalations", (c) => {
    const rows = listEscalations(db)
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
    markEscalationHandled(db, Number(body.id));
    return c.redirect("/admin/escalations", 302);
  });

  // ── 设置 ───────────────────────────────────────────────────
  const settingsPage = (errors: string[] = [], notice = ""): string => {
    const s = getAllSettings(db);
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
        <label>兜底话术(FAQ 未命中时使用)</label>
        <textarea name="fallbackScript">${escapeHtml(s.fallbackScript)}</textarea>
        <button type="submit">保存</button>
      </form></div>`,
    );
  };

  app.get("/admin/settings", (c) => c.html(settingsPage()));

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
    if (errors.length > 0) {
      return c.html(settingsPage(errors), 400);
    }

    for (const key of [...numeric, "fallbackScript", "shopName"] as SettingKey[]) {
      if (body[key] !== undefined) {
        setSetting(db, key, String(body[key]));
      }
    }
    onSettingsUpdated?.();
    return c.html(settingsPage([], "已保存,立即生效(无需重启)"));
  });

  function knowledgePage(scope: KnowledgeScope, title: string, current: string, notice = "", errors: string[] = []): string {
    const queue = options.knowledgeIndex?.queue.list() ?? new Map();
    const rows = listKnowledgeDocuments(db, scope).map((document) => {
      const analysis = getDocumentAnalysis(db, document.id);
      const queueEntry = queue.get(document.id);
      let badge = "";
      if (queueEntry?.status === "pending") {
        badge = `<span class="status warn">整理中(重试 ${queueEntry.retryCount}/${queueEntry.maxRetries})</span>`;
      } else if (queueEntry?.status === "failed") {
        badge = `<span class="status error" title="${escapeHtml(queueEntry.lastError ?? "")}">整理失败</span>`;
      } else {
        badge = `<span class="status ${document.status === "active" ? "success" : "muted"}">${document.status === "active" ? "可用" : "已停用"}</span>`;
      }
      return `<tr>
        <td>${escapeHtml(document.title)}</td>
        <td>${badge}${analysis ? `<div class="hint">${escapeHtml(analysis.documentType)} · ${escapeHtml(analysis.summary)}</div>` : ""}</td>
        <td>${new Date(document.updatedAt).toLocaleString("zh-CN")}</td>
        <td><div class="product-actions">${analysis?.extractionStatus === "needs_review" ? `<a class="faq-action edit-action" href="${current}/review?id=${document.id}">审核资料</a>` : ""}<form method="post" action="${current}/status"><input type="hidden" name="id" value="${document.id}"><input type="hidden" name="status" value="${document.status === "active" ? "disabled" : "active"}"><button class="secondary" type="submit">${document.status === "active" ? "停用" : "启用"}</button></form><form method="post" action="${current}/delete"><input type="hidden" name="id" value="${document.id}"><button class="faq-action delete-action" type="submit">删除</button></form></div></td>
      </tr>`;
    }).join("");
    return layout(title, current, `${errorBox(errors)}${okBox(notice)}
      <div class="card"><table><tr><th>资料名称</th><th>状态</th><th>最近更新</th><th></th></tr>${rows || '<tr><td colspan="4" class="empty">还没有导入资料。</td></tr>'}</table></div>
      <div class="card"><h2>导入资料</h2><form method="post" action="${current}" enctype="multipart/form-data">
        <label>资料名称</label><input name="title" placeholder="例如：2026 退换货政策" required>
        <label>选择文件</label><input type="file" name="file" accept=".txt,.md,.csv,.xlsx,.xls,.pdf,.docx">
        <div class="hint">支持 PDF、Word、TXT、Markdown、CSV 和 Excel。产品资料中的清晰价格表可生成待确认报价，确认前不会影响客户报价。</div>
        <label>或直接粘贴资料内容</label><textarea name="content" placeholder="粘贴政策、产品说明或售后资料"></textarea>
        <button type="submit">导入并立即生效</button>
      </form></div>`);
  }

  for (const [scope, route, title] of [
    ["product", "/admin/products/knowledge", "产品资料导入"],
    ["faq", "/admin/faqs/import", "知识库导入"],
  ] as const) {
    app.get(route, (c) => c.html(knowledgePage(scope, title, route)));
    app.get(`${route}/review`, (c) => {
      const documentId = Number(c.req.query("id"));
      if (scope === "product" && documentId > 0) return c.redirect(`/admin/products/price-review/by-document?docId=${documentId}`, 302);
      const document = listKnowledgeDocuments(db, scope).find((entry) => entry.id === documentId);
      const analysis = getDocumentAnalysis(db, documentId);
      if (!document || !analysis) return c.text("Document not found", 404);
      const facts = listDocumentFactsForReview(db, documentId);
      const links = listDocumentLinksForReview(db, documentId);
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
      const sourceDocument = listKnowledgeDocuments(db, scope).find((entry) => entry.id === Number(body.id));
      const batchId = createPriceReviewBatch(db, `资料审核：${sourceDocument?.title ?? "产品目录"}`, prices);
      return c.redirect(`/admin/products/price-review?id=${batchId}`, 303);
    });
    app.post(`${route}/review/confirm`, async (c) => {
      const body = await c.req.parseBody();
      const documentId = Number(body.id);
      const changed = confirmDocumentFacts(db, documentId);
      return c.html(knowledgePage(scope, title, route, `已确认 ${changed} 条资料字段，客服将只使用已确认字段。`));
    });
    app.post(route, async (c) => {
      const body = await c.req.parseBody();
      const file = body.file instanceof File ? body.file : undefined;
      if (file && file.size > MAX_KNOWLEDGE_UPLOAD_BYTES) {
        return c.html(knowledgePage(scope, title, route, "", ["文件不能超过 25MB；请拆分文件后再导入。"]), 413);
      }
      let content = String(body.content ?? "").trim();
      let extractedPrices: ExtractedPrice[] = [];
      let extractedLinks: import("../domain/documentLinks.js").ExtractedDocumentLink[] = [];
      if (!content && file) {
        const extension = file.name.split(".").pop()?.toLowerCase();
        if (["xlsx", "xls", "csv"].includes(extension ?? "")) {
          const rows = parseWorkbook(Buffer.from(await file.arrayBuffer()), file.name);
          content = rows.map((row) => Object.entries(row.raw).map(([key, value]) => `${key}: ${value}`).join("; ")).join("\n");
          extractedPrices = extractPricesFromRows(rows);
        } else {
          const buffer = Buffer.from(await file.arrayBuffer());
          content = await extractDocumentText(buffer, file.name);
          extractedPrices = extractPricesFromText(content);
          extractedLinks = await extractPdfLinks(buffer, file.name);
        }
      }
      try {
        const documentTitle = String(body.title ?? "");
        const documentId = importKnowledgeDocument(db, { scope, title: documentTitle, content }, options.knowledgeIndex?.semanticIndex);
        const analysis = analyzeDocument(documentTitle, content);
        saveDocumentAnalysis(db, documentId, file?.name, analysis);
        saveDocumentLinks(db, documentId, extractedLinks);
        let indexingNotice = "";
        if (options.knowledgeIndex) {
          try {
            await options.knowledgeIndex.indexDocument(documentId);
          } catch (error) {
            // The document remains searchable via lexical recall.
            options.knowledgeIndex.queue.enqueue(documentId, error instanceof Error ? error.message : String(error));
            indexingNotice = "资料已保存，语义整理将在连接恢复后自动完成。";
          }
        }
        if (scope === "product" && extractedPrices.length > 0 && file) {
          const batchId = createPriceReviewBatch(db, file.name, extractedPrices, documentId);
          return c.redirect(`/admin/products/price-review?id=${batchId}`, 302);
        }
        const analysisNotice = analysis.extractionStatus === "ready"
          ? analysis.summary
          : `${analysis.summary} 此资料不会用于需要精确核验的价格或检测结果，直到审核确认。`;
        return c.html(knowledgePage(scope, title, route, indexingNotice || analysisNotice));
      } catch (error) {
        return c.html(knowledgePage(scope, title, route, "", [error instanceof Error ? error.message : "导入失败"]), 400);
      }
    });
    app.post(`${route}/status`, async (c) => {
      const body = await c.req.parseBody();
      setKnowledgeDocumentStatus(db, Number(body.id), body.status === "disabled" ? "disabled" : "active");
      return c.redirect(route, 302);
    });
    app.post(`${route}/delete`, async (c) => {
      const body = await c.req.parseBody();
      const id = Number(body.id);
      if (Number.isInteger(id) && id > 0) db.prepare("DELETE FROM knowledge_documents WHERE id = ? AND scope = ?").run(id, scope);
      return c.redirect(route, 302);
    });
    app.post(`${route}/review/link`, async (c) => {
      const body = await c.req.parseBody();
      const id = Number(body.id);
      updateDocumentLink(db, id, { url: String(body.url ?? ""), productCode: String(body.productCode ?? ""), productName: String(body.productName ?? ""), specification: String(body.specification ?? ""), status: body.status === "confirmed" ? "confirmed" : "needs_review" });
      return c.redirect(`${route}/review?id=${Number(body.documentId)}`, 302);
    });
    app.post(`${route}/review/link/delete`, async (c) => {
      const body = await c.req.parseBody();
      deleteDocumentLink(db, Number(body.id));
      return c.redirect(`${route}/review?id=${Number(body.documentId)}`, 302);
    });
  }

  app.get("/admin/products/import", (c) => c.redirect("/admin/import", 302));

  const priceReviewPage = (batchId: number, errors: string[] = [], notice = ""): string => {
    const batch = getPriceReviewBatch(db, batchId);
    if (!batch) return layout("待确认报价", "/admin/products/knowledge", errorBox(["未找到该报价批次"]));
    // Match links to products + keep all links for fallback display
    const links: Map<string, string> = new Map();
    const allLinks: Array<{ code: string | null; url: string }> = [];
    if (batch.documentId) {
      const linkRows = db.prepare("SELECT url FROM knowledge_document_links WHERE document_id = ? AND status = 'needs_review'").all(batch.documentId) as Array<{ url: string }>;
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
    const rows = [...grouped.entries()].map(([code, candidates]) => {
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
  app.get("/admin/products/price-review/by-document", (c) => {
    const docId = Number(c.req.query("docId"));
    const batch = db.prepare("SELECT id FROM price_review_batches WHERE document_id = ? ORDER BY id DESC LIMIT 1").get(docId) as { id: number } | undefined;
    if (batch) return c.redirect(`/admin/products/price-review?id=${batch.id}`, 302);
    return c.redirect("/admin/products/knowledge", 302);
  });
  app.get("/admin/products/price-review", (c) => c.html(priceReviewPage(Number(c.req.query("id")))));
  app.post("/admin/products/price-review/confirm", async (c) => {
    const body = await c.req.parseBody();
    const id = Number(body.id);
    const result = applyPriceReviewBatch(db, id);
    return c.html(result.ok ? priceReviewPage(id, [], "报价规则已启用，下一条客户询价会使用新价格。") : priceReviewPage(id, result.errors));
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
    updatePriceReviewCandidate(db, id, input);
    return c.redirect(`/admin/products/price-review?id=${batchId}`, 302);
  });
  app.post("/admin/products/price-review/delete", async (c) => {
    const body = await c.req.parseBody();
    const id = Number(body.id);
    const batchId = Number(body.batchId);
    deletePriceReviewCandidate(db, id);
    return c.redirect(`/admin/products/price-review?id=${batchId}`, 302);
  });

  if (chat) {
    app.route("/", createChatRoutes(chat, modelLabel));
  }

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
    const report = importProductRows(db, rows, file.name);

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

  return app;
}
