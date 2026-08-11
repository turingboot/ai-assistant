import { Hono } from "hono";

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

/** JSON backend for the React debug-chat page. */
export function createChatRoutes(backend: ChatBackend, modelLabel: string): Hono {
  const app = new Hono();
  const transcript: ChatTurn[] = [];
  let processing = false;

  const apiState = () => ({ transcript, modelLabel, processing });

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

    transcript.push({ role: "customer", text: message });
    processing = true;
    try {
      const { reply, tools, ms } = await backend.send(SESSION_ID, message);
      transcript.push({ role: "bot", text: reply || "模型没有返回文本", tools, ms });
      processing = false;
      return c.json(apiState());
    } catch (error) {
      processing = false;
      return c.json({ error: errorMessage(error), ...apiState() }, 500);
    } finally {
      processing = false;
    }
  });
  app.post("/admin/api/chat/reset", (c) => {
    transcript.length = 0;
    backend.reset(SESSION_ID);
    return c.json(apiState());
  });

  return app;
}
