/**
 * 终端对话工具:直接和客服大脑聊天,绕过 WhatsApp 通道。
 * 看回复效果、调提示词、测议价抗性都用这个,不需要 Meta 账号。
 *
 *   export ANTHROPIC_API_KEY=...
 *   npx tsx scripts/chat-cli.ts [数据库路径]
 *
 * 会显示模型调了哪些工具、工具返回了什么,便于排查「为什么这么回」。
 * 输入 /quit 退出,/new 重开一轮会话。
 */
import { createInterface } from "node:readline/promises";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import "dotenv/config";
import { createPostgresDb } from "../src/db/postgres.js";
import { createBrainSession, type BrainSession } from "../src/brain/agent.js";
import { createCustomerTools } from "../src/brain/tools/index.js";
import { buildSystemPrompt } from "../src/brain/prompt.js";
import { getSetting } from "../src/domain/postgres/settings.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const modelId = process.env.MODEL ?? "claude-opus-4-8";
const waId = process.env.WA_ID ?? "8613800000000";

if (!process.env.ANTHROPIC_API_KEY) {
  console.error(
    "\n需要 ANTHROPIC_API_KEY 才能对话(回复由模型生成)。\n" +
      "  export ANTHROPIC_API_KEY=sk-ant-...\n",
  );
  process.exit(1);
}

const db = await createPostgresDb(databaseUrl);
const modelRuntime = await ModelRuntime.create();
const model = modelRuntime.getModel("anthropic", modelId);
if (!model) {
  console.error(`找不到模型 ${modelId}`);
  process.exit(1);
}

const systemPrompt = buildSystemPrompt({
  shopName: await getSetting(db, "shopName"),
});

async function newSession(): Promise<BrainSession> {
  const brain = await createBrainSession({
    waId,
    model: model as Model<string>,
    modelRuntime,
    systemPrompt,
    tools: createCustomerTools({ db, waId }),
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

console.log(`\n\x1b[1m客服对话调试\x1b[0m  数据库 PostgreSQL  模型 ${modelId}  客户号 ${waId}`);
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
