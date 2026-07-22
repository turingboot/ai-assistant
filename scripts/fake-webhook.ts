/**
 * 伪造入站 webhook:向本地服务发一条带正确签名的客户消息,
 * 走完整通道链路(验签 → 去重 → 调度 → 大脑 → 出站)。
 *
 * 用来测通道与调度层。看回复内容请用 chat-cli.ts —— 这里的回复会走 Graph API,
 * 本地没有真实 WhatsApp 凭证,发送会失败,回复文本只出现在服务日志里。
 *
 *   npx tsx scripts/fake-webhook.ts "马克杯 100 个多少钱"
 *   npx tsx scripts/fake-webhook.ts --burst          # 连发三条,验证 debounce 合并
 *   npx tsx scripts/fake-webhook.ts --customers 20   # 20 客户并发
 *
 * 环境变量:WHATSAPP_APP_SECRET(必须与服务端一致)、URL(默认 localhost:3000)
 */
import { createHmac, randomUUID } from "node:crypto";

const secret = process.env.WHATSAPP_APP_SECRET ?? "y";
const baseUrl = process.env.URL ?? "http://localhost:3000";
const args = process.argv.slice(2);

function flagValue(name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

const burst = args.includes("--burst");
const customerCount = Number(flagValue("--customers") ?? 0);
const message = args.find((a) => !a.startsWith("--") && a !== flagValue("--customers")) ?? "你好";

function payload(waId: string, text: string): string {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "WABA",
        changes: [
          {
            field: "messages",
            value: {
              messages: [
                {
                  from: waId,
                  id: `wamid.fake.${randomUUID()}`,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: "text",
                  text: { body: text },
                },
              ],
            },
          },
        ],
      },
    ],
  });
}

async function send(waId: string, text: string): Promise<void> {
  const raw = payload(waId, text);
  const signature = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
  const started = Date.now();

  const response = await fetch(`${baseUrl}/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": signature },
    body: raw,
  });

  const status = response.status === 200 ? "\x1b[32m200\x1b[0m" : `\x1b[31m${response.status}\x1b[0m`;
  console.log(`${status}  ${waId}  "${text}"  (${Date.now() - started}ms)`);
}

if (customerCount > 0) {
  console.log(`向 ${baseUrl} 并发发送 ${customerCount} 个客户的消息…\n`);
  const started = Date.now();
  await Promise.all(
    Array.from({ length: customerCount }, (_, i) =>
      send(`8613800${String(i).padStart(6, "0")}`, `我是客户${i},${message}`),
    ),
  );
  console.log(`\n全部入站完成,耗时 ${Date.now() - started}ms(处理是异步的,看服务日志)`);
} else if (burst) {
  const waId = "8613800000001";
  console.log(`连发三条(验证 debounce 合并成一次回复)…\n`);
  await send(waId, "在吗");
  await send(waId, "我想买马克杯");
  await send(waId, "要 100 个");
  console.log("\n服务端应只跑一次 turn,三条合并成一条 prompt");
} else {
  await send("8613800000001", message);
}

console.log(
  "\n提示:回复走 Graph API,本地无真实 WhatsApp 凭证会发送失败。\n" +
    "在服务日志里搜 outbound not sent 可看到被拦的原因;想看回复内容请用 scripts/chat-cli.ts",
);
