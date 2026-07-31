import { Hono } from "hono";
import { escapeHtml, layout } from "./views.js";

export interface ChatTurn {
  role: "customer" | "bot";
  text: string;
  tools?: string[];
  ms?: number;
}

export interface ChatBackend {
  send(sessionId: string, text: string): Promise<{ reply: string; tools: string[]; ms: number }>;
  reset(sessionId: string): void;
  resetAll(): void;
}

const SESSION_ID = "debug-console";

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);

  const details: string[] = [];
  const cause = error.cause;
  if (cause instanceof Error && cause.message && cause.message !== error.message) {
    details.push(cause.message);
  }
  const providerError = error as Error & { code?: unknown; status?: unknown };
  if (providerError.code) details.push(`code=${String(providerError.code)}`);
  if (providerError.status) details.push(`status=${String(providerError.status)}`);

  return details.length > 0
    ? `${error.message} (${details.join(", ")})`
    : error.message;
}

export function createChatRoutes(backend: ChatBackend, modelLabel: string): Hono {
  const app = new Hono();
  const transcript: ChatTurn[] = [];
  let processing = false;

  const render = (error?: string): string => {
    const bubbles = transcript.map((turn) => {
      if (turn.role === "customer") {
        return `<div class="turn customer"><div class="who">客户</div><div class="bubble">${escapeHtml(turn.text)}</div></div>`;
      }
      const meta = [
        turn.tools && turn.tools.length > 0 ? `调用工具：${turn.tools.join("、")}` : null,
        turn.ms === undefined ? null : `${turn.ms}ms`,
      ].filter(Boolean).join(" · ");
      return `<div class="turn bot"><div class="who">客服机器人</div><div class="bubble">${escapeHtml(turn.text)}</div>${meta ? `<div class="meta">${escapeHtml(meta)}</div>` : ""}</div>`;
    }).join("");

    const examples = ["Retatrutide 5mg 多少钱？", "Retatrutide 有哪些规格？", "请查 RET-26032001 的检测报告", "How much for 500 units?"];
    return layout("调试对话", "/admin/chat", `<style>
      .chat { background:#fff; border:1px solid #d8dde3; border-radius:8px; padding:16px; min-height:320px; max-height:60vh; overflow-y:auto; margin-bottom:12px; }
      .turn { margin-bottom:14px; }.who,.meta { font-size:12px; color:#57606a; margin-bottom:3px; }.bubble { display:inline-block; padding:9px 13px; border-radius:8px; font-size:14px; line-height:1.6; white-space:pre-wrap; max-width:80%; }.customer .bubble { background:#dbeafe; }.bot .bubble { background:#f0f2f5; }.meta { margin-top:4px; }.chat-row { display:flex; gap:8px; align-items:flex-start; }.chat-row input { flex:1; }.chat-row button { margin-top:0; white-space:nowrap; }.chat-row button:disabled { opacity:.6; cursor:not-allowed; }.samples a { display:inline-block; margin:0 8px 8px 0; padding:4px 10px; font-size:13px; background:#fff; border:1px solid #d8dde3; border-radius:8px; color:#0a66c2; text-decoration:none; }
    </style>${error ? `<div class="error">${escapeHtml(error)}</div>` : ""}
      <div class="chat" id="chat">${bubbles || '<div class="empty">还没有对话</div>'}</div>
      <form method="post" action="/admin/chat" class="chat-row" id="chat-form">
        <input name="message" id="chat-message" placeholder="以客户身份输入一条消息" autofocus autocomplete="off" required>
        <button type="submit" id="chat-submit">发送</button>
      </form>
      <div class="samples" style="margin-top:12px">${examples.map((question) => `<a href="/admin/chat/ask?q=${encodeURIComponent(question)}">${escapeHtml(question)}</a>`).join("")}</div>
      <script>
        let chatSubmitting = false;
        const chatForm = document.getElementById("chat-form");
        const chatSubmit = document.getElementById("chat-submit");
        chatForm?.addEventListener("submit", (event) => {
          if (chatSubmitting) {
            event.preventDefault();
            return;
          }
          chatSubmitting = true;
          const chatMessage = document.getElementById("chat-message");
          if (chatMessage instanceof HTMLInputElement) chatMessage.readOnly = true;
          if (chatSubmit) {
            chatSubmit.disabled = true;
            chatSubmit.textContent = "发送中...";
          }
        });
        const chatLog = document.getElementById("chat");
        if (chatLog) chatLog.scrollTop = chatLog.scrollHeight;
      </script>
      <div class="card" style="margin-top:16px"><div class="hint">此页面与真实客服使用相同的客服逻辑。当前模型：<code>${escapeHtml(modelLabel)}</code></div><form method="post" action="/admin/chat/reset"><button type="submit" class="danger">清空对话</button></form></div>`);
  };

  const runTurn = async (text: string): Promise<string | undefined> => {
    transcript.push({ role: "customer", text });
    try {
      const { reply, tools, ms } = await backend.send(SESSION_ID, text);
      transcript.push({ role: "bot", text: reply || "模型没有返回文本", tools, ms });
      return undefined;
    } catch (error) {
      return errorMessage(error);
    }
  };

  const apiState = () => ({ transcript, modelLabel });

  app.get("/admin/api/chat", (c) => c.json(apiState()));
  app.post("/admin/api/chat", async (c) => {
    let message = "";
    try {
      const body = await c.req.json<{ message?: unknown }>();
      message = String(body.message ?? "").trim();
    } catch {
      return c.json({ error: "请求格式无效" }, 400);
    }
    if (!message) return c.json({ error: "请输入消息" }, 400);
    if (processing) return c.json({ error: "上一条消息正在处理，请稍后再试" }, 429);
    processing = true;
    try {
      const error = await runTurn(message);
      return error ? c.json({ error, ...apiState() }, 500) : c.json(apiState());
    } finally { processing = false; }
  });
  app.post("/admin/api/chat/reset", (c) => {
    transcript.length = 0;
    backend.reset(SESSION_ID);
    return c.json(apiState());
  });

  app.get("/admin/chat", (c) => c.html(render()));
  app.post("/admin/chat", async (c) => {
    const message = String((await c.req.parseBody()).message ?? "").trim();
    if (!message) return c.html(render("请输入消息。"), 400);
    if (processing) return c.html(render("上一条消息正在处理，请稍后再试。"), 429);
    processing = true;
    try {
      const error = await runTurn(message);
      return error ? c.html(render(error), 500) : c.redirect("/admin/chat", 302);
    } finally { processing = false; }
  });
  app.get("/admin/chat/ask", async (c) => {
    const message = (c.req.query("q") ?? "").trim();
    if (!message) return c.redirect("/admin/chat", 302);
    if (processing) return c.html(render("上一条消息正在处理，请稍后再试。"), 429);
    processing = true;
    try {
      const error = await runTurn(message);
      return error ? c.html(render(error), 500) : c.redirect("/admin/chat", 302);
    } finally { processing = false; }
  });
  app.post("/admin/chat/reset", (c) => { transcript.length = 0; backend.reset(SESSION_ID); return c.redirect("/admin/chat", 302); });
  return app;
}
