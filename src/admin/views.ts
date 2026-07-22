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
  * { box-sizing: border-box; }
  body { font-family: system-ui, -apple-system, "PingFang SC", sans-serif; margin: 0;
         background: #f6f7f9; color: #1f2328; }
  header { background: #fff; border-bottom: 1px solid #d8dde3; padding: 12px 20px; }
  nav a { margin-right: 16px; color: #0a66c2; text-decoration: none; font-size: 14px; }
  nav a.active { font-weight: 600; color: #1f2328; }
  main { max-width: 960px; margin: 24px auto; padding: 0 20px; }
  h1 { font-size: 20px; margin: 0 0 16px; }
  h2 { font-size: 15px; margin: 24px 0 8px; }
  .card { background: #fff; border: 1px solid #d8dde3; border-radius: 8px; padding: 16px; margin-bottom: 16px; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 8px; border-bottom: 1px solid #eaecef; vertical-align: top; }
  th { color: #57606a; font-weight: 500; font-size: 13px; }
  label { display: block; font-size: 13px; color: #57606a; margin: 10px 0 4px; }
  input, textarea { width: 100%; padding: 7px 9px; border: 1px solid #d8dde3; border-radius: 6px;
                    font: inherit; font-size: 14px; }
  textarea { min-height: 72px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  button { background: #1f6feb; color: #fff; border: 0; border-radius: 6px; padding: 8px 14px;
           font: inherit; font-size: 14px; cursor: pointer; margin-top: 12px; }
  button.danger { background: #cf222e; padding: 4px 10px; font-size: 13px; margin: 0; }
  .hint { font-size: 12px; color: #57606a; margin-top: 4px; line-height: 1.5; }
  .error { background: #fff1f0; border: 1px solid #ffa198; color: #82071e;
           padding: 12px; border-radius: 6px; margin-bottom: 16px; font-size: 14px; }
  .ok { background: #eaf7ee; border: 1px solid #99d8a8; color: #0a5c1f;
        padding: 12px; border-radius: 6px; margin-bottom: 16px; font-size: 14px; }
  .empty { color: #57606a; font-size: 14px; padding: 12px 0; }
`;

const NAV = [
  ["/admin/chat", "调试对话"],
  ["/admin/products", "产品与价格"],
  ["/admin/faqs", "常见问题"],
  ["/admin/import", "批量导入"],
  ["/admin/escalations", "转人工"],
  ["/admin/settings", "设置"],
] as const;

export function layout(title: string, current: string, body: string): string {
  const nav = NAV.map(
    ([href, label]) =>
      `<a href="${href}"${href === current ? ' class="active"' : ""}>${label}</a>`,
  ).join("");
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · 客服后台</title><style>${STYLE}</style></head>
<body><header><nav>${nav}</nav></header><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
}

export function errorBox(messages: string[]): string {
  if (messages.length === 0) return "";
  return `<div class="error">${messages.map((m) => escapeHtml(m)).join("<br>")}</div>`;
}

export function okBox(message: string): string {
  return message ? `<div class="ok">${escapeHtml(message)}</div>` : "";
}
