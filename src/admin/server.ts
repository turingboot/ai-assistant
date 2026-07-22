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
import { deleteFaq, listFaqs, upsertFaq } from "../domain/faqs.js";
import { listEscalations, markEscalationHandled } from "../domain/escalations.js";
import { getAllSettings, setSetting, type SettingKey } from "../domain/settings.js";
import { importProductRows, parseWorkbook } from "./import.js";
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
}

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
  const { db, password, username = "admin", chat, modelLabel = "未配置" } = options;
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
          <td>
            <form method="post" action="/admin/products/delete">
              <input type="hidden" name="code" value="${escapeHtml(p.code)}">
              <button class="danger" type="submit">删除</button>
            </form>
          </td>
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
  const faqsPage = (errors: string[] = []): string => {
    const rows = listFaqs(db)
      .map(
        (f) => `<tr>
          <td>${escapeHtml(f.question)}</td>
          <td>${escapeHtml(f.answer)}</td>
          <td><form method="post" action="/admin/faqs/delete">
            <input type="hidden" name="id" value="${f.id}">
            <button class="danger" type="submit">删除</button>
          </form></td>
        </tr>`,
      )
      .join("");

    return layout(
      "常见问题",
      "/admin/faqs",
      `${errorBox(errors)}
      <div class="card"><table>
        <tr><th>问题</th><th>标准答案</th><th></th></tr>
        ${rows || '<tr><td colspan="3" class="empty">还没有常见问题。</td></tr>'}
      </table></div>
      <div class="card">
        <h2>新增</h2>
        <form method="post" action="/admin/faqs">
          <label>问题</label><input name="question" required>
          <label>标准答案</label><textarea name="answer" required></textarea>
          <div class="hint">机器人命中时会以这里的答案为准转述,并按客户语言改写措辞,但不会改变其中的事实与数字。</div>
          <button type="submit">保存</button>
        </form>
      </div>`,
    );
  };

  app.get("/admin/faqs", (c) => c.html(faqsPage()));

  app.post("/admin/faqs", async (c) => {
    const body = await c.req.parseBody();
    const question = String(body.question ?? "").trim();
    const answer = String(body.answer ?? "").trim();
    if (!question || !answer) {
      return c.html(faqsPage(["问题与答案都不能为空"]), 400);
    }
    upsertFaq(db, { question, answer });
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
    return c.html(settingsPage([], "已保存,立即生效(无需重启)"));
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
