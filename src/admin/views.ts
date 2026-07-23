/**
 * 管理后台页面(服务端渲染的最小 HTML)。
 * 不引前端框架:V1.0 的后台就是几张表单,构建链路越短越好维护。
 */

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const STYLE = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { font-family: Inter, ui-sans-serif, system-ui, -apple-system, "PingFang SC", sans-serif; margin: 0; min-height: 100vh;
         background: #f7f9fc; color: #1e293b; display: flex; }
  aside { position: sticky; top: 0; width: 256px; height: 100vh; flex: 0 0 256px; padding: 0 10px; overflow-y: auto; background: #213b6b; }
  .brand { display: flex; align-items: center; min-height: 64px; color: #eef4ff; font-size: 16px; font-weight: 600; letter-spacing: 0;
           padding: 0 16px; border-bottom: 1px solid rgba(255,255,255,.1); margin-bottom: 14px; }
  nav { display: flex; flex-direction: column; align-items: stretch; gap: 4px; padding-bottom: 20px; }
  nav a { display: flex; align-items: center; gap: 16px; min-height: 52px; color: #becbe1; text-decoration: none; font-size: 15px; line-height: 22px; padding: 0 16px; border-radius: 16px; }
  nav a:hover { background: rgba(71, 126, 244, .35); color: #fff; }
  nav a.active { font-weight: 600; color: #fff; background: #2f68ed; box-shadow: 0 4px 10px rgba(23, 67, 164, .2); }
  .nav-icon { width: 24px; height: 24px; flex: 0 0 24px; color: #aabbd6; stroke: currentColor; stroke-width: 1.9; fill: none; }
  nav a:hover .nav-icon, nav a.active .nav-icon { color: #fff; }
  nav details { width: 100%; }
  nav summary { position: relative; display: flex; align-items: center; gap: 16px; min-height: 52px; list-style: none; cursor: pointer; color: #becbe1; font-size: 15px; line-height: 22px; padding: 0 38px 0 16px; border-radius: 16px; }
  nav summary::-webkit-details-marker { display: none; }
  nav summary::after { content: "+"; position: absolute; right: 13px; color: #94a3b8; font-size: 17px; font-weight: 400; }
  nav details[open] summary::after { content: "−"; }
  nav details[open] summary, nav summary:hover { color: #fff; background: rgba(71, 126, 244, .35); }
  nav .submenu { margin: 2px 0 5px 24px; padding-left: 8px; border-left: 1px solid rgba(190, 203, 225, .38); }
  nav .submenu a { min-height: 42px; gap: 10px; font-size: 13px; padding: 0 10px; border-radius: 10px; }
  nav .submenu .nav-icon { width: 18px; height: 18px; flex-basis: 18px; }
  .admin-content { min-width: 0; width: 100%; }
  .page-header { display: flex; align-items: center; min-height: 64px; padding: 0 40px; background: #fff; border-bottom: 1px solid #e2e8f0; }
  main { width: 100%; max-width: 1600px; margin: 0 auto; padding: 24px 40px 48px; }
  h1 { font-size: 16px; line-height: 24px; margin: 0; font-weight: 650; color: #0f172a; letter-spacing: 0; }
  h2 { font-size: 15px; margin: 0 0 14px; color: #0f172a; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 6px; padding: 18px; margin-bottom: 16px; box-shadow: 0 1px 2px rgba(15, 23, 42, .04); }
  .faq-layout { display: grid; grid-template-columns: minmax(0, 1.45fr) minmax(320px, .85fr); gap: 18px; align-items: start; }
  .faq-panel { min-width: 0; padding: 0; overflow: hidden; }
  .faq-list-panel { border-top: 3px solid #2f68ed; }
  .faq-editor-panel { border-top: 3px solid #8b5cf6; padding: 20px; }
  .faq-panel-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 18px 18px 10px; }
  .faq-panel h2 { margin: 0; }
  .faq-total, .editor-state { color: #64748b; font-size: 12px; }
  .table-scroll { overflow-x: auto; padding: 0 10px; }
  .faq-answer-cell { max-width: 320px; color: #475569; }
  .selected-row td { background: #eff6ff; }
  .faq-actions { display: flex; align-items: center; gap: 8px; white-space: nowrap; }
  .faq-actions form, .product-actions form { margin: 0; }
  .product-actions { display: flex; align-items: center; gap: 8px; white-space: nowrap; }
  .faq-action { display: inline-flex; align-items: center; justify-content: center; min-width: 52px; height: 30px; padding: 0 10px; border: 1px solid transparent; border-radius: 6px; font: inherit; font-size: 13px; line-height: 1; text-decoration: none; cursor: pointer; margin: 0; }
  .edit-action { color: #2563eb; background: #eff6ff; border-color: #bfdbfe; }
  .edit-action:hover { color: #1d4ed8; background: #dbeafe; }
  .delete-action { color: #dc2626; background: #fef2f2; border-color: #fecaca; }
  .delete-action:hover { color: #b91c1c; background: #fee2e2; }
  .cancel-link { color: #64748b; font-size: 13px; text-decoration: none; }
  .cancel-link:hover { text-decoration: underline; }
  .product-edit-card { width: min(100%, 980px); margin: 8px auto 24px; padding: 0; overflow: hidden; border-color: #dbe4f0; }
  .product-edit-heading { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 24px 28px 20px; }
  .product-edit-heading h2 { margin: 3px 0 0; font-size: 18px; }
  .eyebrow { color: #64748b; font-size: 12px; letter-spacing: .02em; }
  .product-edit-divider { height: 1px; background: #e2e8f0; }
  .product-edit-form { padding: 24px 28px 28px; }
  .form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 22px; }
  .form-field { min-width: 0; }
  .form-field-wide { grid-column: 1 / -1; }
  .form-actions { display: flex; align-items: center; gap: 12px; margin-top: 22px; padding-top: 18px; border-top: 1px solid #e2e8f0; }
  .form-actions .cancel-link { margin: 0; }
  .cancel-link { display: inline-block; margin: 14px 0 0 10px; color: #64748b; }
  .pagination { display: flex; align-items: center; justify-content: center; gap: 12px; padding: 16px 18px 18px; }
  .page-button { display: inline-flex; align-items: center; min-height: 32px; padding: 0 11px; border: 1px solid #cbd5e1; border-radius: 6px; color: #334155; text-decoration: none; font-size: 13px; background: #fff; }
  .page-button:hover { border-color: #2563eb; color: #2563eb; }
  .page-button.disabled { color: #cbd5e1; background: #f8fafc; }
  .page-count { color: #64748b; font-size: 13px; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid #e2e8f0; vertical-align: top; }
  th { color: #64748b; font-weight: 500; font-size: 13px; background: #f8fafc; }
  label { display: block; font-size: 13px; color: #475569; margin: 12px 0 5px; }
  input, textarea { width: 100%; padding: 8px 10px; border: 1px solid #cbd5e1; border-radius: 6px;
                    font: inherit; font-size: 14px; }
  input:focus, textarea:focus { outline: 2px solid #bfdbfe; outline-offset: 0; border-color: #2563eb; }
  textarea { min-height: 72px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  button { background: #2563eb; color: #fff; border: 0; border-radius: 6px; padding: 8px 14px;
           font: inherit; font-size: 14px; cursor: pointer; margin-top: 12px; }
  button:hover { background: #1d4ed8; }
  button.danger { background: #cf222e; padding: 4px 10px; font-size: 13px; margin: 0; }
  button.secondary { background: #eef2f6; color: #344252; padding: 4px 10px; font-size: 13px; margin: 0; }
  .status { display: inline-block; font-size: 12px; padding: 2px 7px; border-radius: 4px; }
  .status.success { color: #166534; background: #dcfce7; }
  .status.muted { color: #64748b; background: #f1f5f9; }
  .status.warn { color: #9c5a0b; background: #fef9c3; }
  .status.error { color: #b91c1c; background: #fecaca; }
  .hint { font-size: 12px; color: #57606a; margin-top: 4px; line-height: 1.5; }
  .error { background: #fff1f0; border: 1px solid #ffa198; color: #82071e;
           padding: 12px; border-radius: 6px; margin-bottom: 16px; font-size: 14px; }
  .ok { background: #eaf7ee; border: 1px solid #99d8a8; color: #0a5c1f;
        padding: 12px; border-radius: 6px; margin-bottom: 16px; font-size: 14px; }
  .empty { color: #57606a; font-size: 14px; padding: 12px 0; }
  @media (max-width: 760px) {
    body { display: block; }
    aside { position: static; width: 100%; height: auto; min-height: auto; padding: 0 12px; }
    .brand { min-height: 56px; margin-bottom: 8px; }
    nav { flex-direction: row; flex-wrap: wrap; }
    nav details { width: auto; }
    nav .submenu { position: absolute; z-index: 3; min-width: 172px; background: #0f172a; padding: 5px 8px; box-shadow: 0 8px 18px rgba(15, 23, 42, .25); }
    .page-header { min-height: 56px; padding: 0 18px; }
    main { padding: 20px 18px 36px; overflow-x: auto; }
    .faq-layout { grid-template-columns: 1fr; }
    .product-edit-heading, .product-edit-form { padding-left: 18px; padding-right: 18px; }
    .form-grid { grid-template-columns: 1fr; }
    .form-field-wide { grid-column: auto; }
  }
`;

const NAV = [
  ["/admin/chat", "调试对话"],
  ["/admin/escalations", "转人工"],
  ["/admin/settings", "设置"],
] as const;

function navIcon(name: string): string {
  const paths: Record<string, string> = {
    grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    chat: '<path d="M20 11.5a7.5 7.5 0 0 1-8 7.5 8.5 8.5 0 0 1-3.8-.9L4 19l1-3.3A7.5 7.5 0 1 1 20 11.5Z"/>',
    products: '<path d="M4 19V5M4 19h16M8 16v-4M12 16V8M16 16v-7"/>',
    faqs: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
    import: '<path d="M12 3v12m0 0 4-4m-4 4-4-4M5 21h14"/>',
    hand: '<path d="M6 11V5a1 1 0 0 1 2 0v5m0-2V3a1 1 0 0 1 2 0v5m0 0V4a1 1 0 0 1 2 0v4m0 1V5a1 1 0 0 1 2 0v7l1-1a2 2 0 0 1 3 2l-1.5 4A4 4 0 0 1 12.7 20H10a5 5 0 0 1-4.6-3L4 13a1.5 1.5 0 0 1 2-2Z"/>',
    settings: '<path d="M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z"/><path d="m19.4 15 .1.1a2 2 0 1 1-2.8 2.8l-.1-.1a2 2 0 0 0-3.4 1.4v.2a2 2 0 1 1-4 0v-.2a2 2 0 0 0-3.4-1.4l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A2 2 0 0 0 1.7 12a2 2 0 1 1 1.3-3.8 2 2 0 0 0 3.4-1.4v-.2a2 2 0 1 1 4 0v.2a2 2 0 0 0 3.4 1.4l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a2 2 0 0 0 1.4 3.4 2 2 0 1 1 3.8 1.3 2 2 0 0 0-2.3 1.3Z"/>',
  };
  return `<svg class="nav-icon" viewBox="0 0 24 24" aria-hidden="true">${paths[name] ?? paths.grid}</svg>`;
}

function navLink(href: string, label: string, current: string, icon = "grid"): string {
  return `<a href="${href}"${href === current ? ' class="active"' : ""}>${navIcon(icon)}<span>${label}</span></a>`;
}

function navGroup(label: string, rootLabel: string, href: string, children: ReadonlyArray<readonly [string, string]>, current: string): string {
  const icon = href.includes("faqs") ? "faqs" : "products";
  return `<details open><summary>${navIcon(icon)}<span>${label}</span></summary><div class="submenu">
    ${navLink(href, rootLabel, current, icon)}${children.map(([childHref, childLabel]) => navLink(childHref, childLabel, current, "import")).join("")}
  </div></details>`;
}

export function layout(title: string, current: string, body: string): string {
  const nav = [
    navLink("/admin/chat", "调试对话", current, "chat"),
    navGroup("产品与价格", "产品列表", "/admin/products", [["/admin/products/import", "批量导入"], ["/admin/products/knowledge", "产品资料导入"]], current),
    navGroup("常见问题", "问答列表", "/admin/faqs", [["/admin/faqs/import", "知识库导入"]], current),
    ...NAV.slice(1).map(([href, label]) => navLink(href, label, current, href.includes("settings") ? "settings" : "hand")),
  ].join("");
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · 客服后台</title><style>${STYLE}</style></head>
<body><aside><div class="brand">客服助手</div><nav>${nav}</nav></aside><div class="admin-content"><header class="page-header"><h1>${escapeHtml(title)}</h1></header><main>${body}</main></div></body></html>`;
}

export function errorBox(messages: string[]): string {
  if (messages.length === 0) return "";
  return `<div class="error">${messages.map((m) => escapeHtml(m)).join("<br>")}</div>`;
}

export function okBox(message: string): string {
  return message ? `<div class="ok">${escapeHtml(message)}</div>` : "";
}
