/**
 * 终端对话工具:直接和客服大脑聊天,绕过 WhatsApp 通道。
 * 看回复效果、调提示词、测议价抗性都用这个,不需要 Meta 账号。
 *
 *   npx tsx scripts/chat-cli.ts
 *
 * provider、模型与凭证的取法与服务端完全一致:读 .env 的 MODEL
 * (provider/模型id),凭证由 pi 的 ModelRuntime 解析。
 *
 * 会显示模型调了哪些工具、工具返回了什么,便于排查「为什么这么回」。
 * 输入 /quit 退出,/new 重开一轮会话。
 */
import { createInterface } from "node:readline/promises";
import "dotenv/config";
import { loadOpenAiCompatProvider, parseModel } from "../src/config.js";
import { createPostgresDb } from "../src/db/postgres.js";
import { createBrainSession, type BrainSession } from "../src/brain/agent.js";
import { resolveModel } from "../src/brain/model.js";
import { createCustomerTools } from "../src/brain/tools/index.js";
import { createCustomerRuntimeExtension } from "../src/brain/pi/customerRuntimeExtension.js";
import { buildSystemPrompt } from "../src/brain/prompt.js";
import { getSetting } from "../src/domain/postgres/settings.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const waId = process.env.WA_ID ?? "8613800000000";

// 先解析模型再开库:配置错时不必先建连接池,报错也保持一行可读信息。
const rawModel = process.env.MODEL;
if (!rawModel) throw new Error("MODEL is required (见 .env.example)");

const { model, modelRuntime, label: modelLabel } = await resolveModel({
  ...parseModel(rawModel),
  openaiCompat: loadOpenAiCompatProvider(process.env),
}).catch((error: unknown) => {
  console.error(`\n${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});

const db = await createPostgresDb(databaseUrl);

const systemPrompt = buildSystemPrompt({
  shopName: await getSetting(db, "shopName"),
});

async function newSession(): Promise<BrainSession> {
  const brain = await createBrainSession({
    waId,
    model,
    modelRuntime,
    systemPrompt,
    tools: createCustomerTools({ db, waId }),
    extensionFactories: [createCustomerRuntimeExtension({ db, waId })],
  });

  // 把工具调用打出来,便于理解模型的决策过程
  brain.session.subscribe((event: { type: string; toolName?: string; isError?: boolean }) => {
    if (event.type === "tool_execution_start") {
      console.log(`\x1b[90m  · 调用工具 ${event.toolName}\x1b[0m`);
    }
    if (event.type === "tool_execution_end" && event.isError) {
      console.log(`\x1b[31m  · 工具出错\x1b[0m`);
    }
  });

  return brain;
}

function lastAssistantText(messages: readonly unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { role?: string; content?: unknown };
    if (message?.role !== "assistant") continue;
    const content = message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      const text = content
        .filter((b): b is { type: string; text: string } => {
          const block = b as { type?: string; text?: unknown };
          return block?.type === "text" && typeof block.text === "string";
        })
        .map((b) => b.text)
        .join("");
      if (text.trim()) return text;
    }
  }
  return "(无回复)";
}

let brain = await newSession();
const rl = createInterface({ input: process.stdin, output: process.stdout });

console.log(`\n\x1b[1m客服对话调试\x1b[0m  数据库 PostgreSQL  模型 ${modelLabel}  客户号 ${waId}`);
console.log("试试:马克杯 100 个多少钱 / 能便宜点吗 / 发货要多久 / How much for 500?");
console.log("命令:/new 重开会话  /quit 退出\n");

for (;;) {
  const input = (await rl.question("\x1b[36m客户 >\x1b[0m ")).trim();
  if (!input) continue;
  if (input === "/quit") break;
  if (input === "/new") {
    brain.dispose();
    brain = await newSession();
    console.log("\x1b[90m(已重开会话)\x1b[0m\n");
    continue;
  }

  const started = Date.now();
  try {
    await brain.session.prompt(input);
    const reply = lastAssistantText(brain.session.agent.state.messages);
    console.log(`\x1b[32m客服 >\x1b[0m ${reply}`);
    console.log(`\x1b[90m       (${Date.now() - started}ms)\x1b[0m\n`);
  } catch (error) {
    console.error(`\x1b[31m出错:${error instanceof Error ? error.message : String(error)}\x1b[0m\n`);
  }
}

brain.dispose();
rl.close();
await db.close();
