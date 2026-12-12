import "dotenv/config";
import { serve } from "@hono/node-server";
import { loadConfig } from "./config.js";
import { createLogger } from "./log.js";
import { createPostgresDb } from "./db/postgres.js";
import type { Database } from "./db/database.js";
import { createGraphClient } from "./channel/graph.js";
import { createWhatsAppWebBridge } from "./channel/whatsappWeb.js";
import qrcode from "qrcode-terminal";
import { createEvolutionClient } from "./channel/evolution.js";
import { resolveModel } from "./brain/model.js";
import { assertCustomerSkillsHealthy } from "./brain/skills/loader.js";
import { createRuntime } from "./runtime.js";
import { runKnowledgeMaintenance } from "./domain/postgres/knowledgeMaintenance.js";

const config = loadConfig(process.env);
const log = createLogger(config.logLevel);

// 在 db / model 之前:纯文件系统校验,是最便宜的失败点。剧本缺失只会让 catalog
// 静默变短,bot 照常回话却没了剧本,所以必须在开始收消息前就炸掉。
assertCustomerSkillsHealthy();

if (!config.databaseUrl) {
  throw new Error("DATABASE_URL is required. PostgreSQL is the only supported database backend.");
}

const db: Database = await createPostgresDb(config.databaseUrl);
log.info("postgresql connected");

// 全进程共享一个 ModelRuntime:凭证与模型目录只解析一次
const { model, modelRuntime, label: modelLabel } = await resolveModel(config);
const fallback = config.fallbackModel
  ? await resolveModel({ ...config.fallbackModel, openaiCompat: config.openaiCompat }, modelRuntime)
  : undefined;

const evolution = config.evolution
  ? createEvolutionClient({
    baseUrl: config.evolution.baseUrl,
    apiKey: config.evolution.apiKey,
    instance: config.evolution.instance,
    sendMinIntervalMs: config.evolution.sendMinIntervalMs,
    breakerFailureThreshold: config.evolution.breakerFailureThreshold,
    breakerCooldownMs: config.evolution.breakerCooldownMs,
  })
  : undefined;

if (!config.whatsapp.accessToken || !config.whatsapp.phoneNumberId) {
  log.warn("WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID 未配置,Meta 通道将无法发送消息");
}

const whatsappWeb = config.whatsappWeb ? createWhatsAppWebBridge({
  config: config.whatsappWeb,
  onQr: (qr) => {
    log.info("WhatsApp Web: 在手机 WhatsApp → 已关联设备中扫描终端二维码");
    qrcode.generate(qr, { small: true });
  },
  onError: (error) => log.error({ err: error }, "WhatsApp Web inbound failed"),
}) : undefined;

const { app, receiveMessage, shutdown: stopRuntime } = await createRuntime({
  config,
  db,
  shopName: config.shopName,
  metaRecoveryDir: "data/meta-inbox",
  modelFor: () => ({ model, modelRuntime }),
  ...(fallback ? { fallbackModelFor: () => ({ model: fallback.model, modelRuntime }) } : {}),
  ...(config.adminUsername && config.adminPassword
    ? { adminUsername: config.adminUsername, adminPassword: config.adminPassword }
    : {}),
  modelLabel,
  graph: createGraphClient({
    accessToken: config.whatsapp.accessToken ?? "",
    phoneNumberId: config.whatsapp.phoneNumberId ?? "",
  }),
  ...(evolution ? { evolution } : {}),
  ...(whatsappWeb ? { whatsappWeb } : {}),
});

if (!config.adminUsername || !config.adminPassword) {
  log.warn("ADMIN_USERNAME / ADMIN_PASSWORD 未配置,管理后台未挂载");
}

const server = serve({ fetch: app.fetch, port: config.port, ...(process.env.HOST ? { hostname: process.env.HOST } : {}) }, (info) => {
  if (process.connected) process.send?.({ type: "ready", port: info.port });
  log.info(
    { port: info.port, model: modelLabel },
    `ai-assistant listening — Meta webhook at /webhook${evolution ? ", Evolution webhook at /webhook/evolution" : ""}`,
  );
  void runKnowledgeMaintenance(db)
    .then((result) => {
      if (result.status === "completed") {
        log.info({ ...result }, "knowledge pipeline upgraded in background");
      } else if (result.status === "busy") {
        log.info({ ...result }, "knowledge pipeline upgrade already running on another instance");
      } else {
        log.debug({ version: result.version }, "knowledge pipeline is current");
      }
    })
    .catch((error: unknown) => log.error({ err: error }, "background knowledge pipeline upgrade failed"));
});

if (whatsappWeb) {
  void whatsappWeb.start(receiveMessage).catch((error: unknown) => {
    log.error({ err: error }, "WhatsApp Web startup failed; restart after fixing the browser configuration");
  });
}

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  stopRuntime();
  server.close();
  try {
    await whatsappWeb?.stop();
    await db.close();
    process.exit(0);
  } catch (error) {
    log.error({ err: error }, "shutdown failed");
    process.exit(1);
  }
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { void shutdown(); });
// Windows cannot deliver POSIX signals gracefully. The desktop supervisor uses IPC.
if (process.connected) {
  process.on("message", (message: unknown) => {
    if (message && typeof message === "object" && "type" in message && message.type === "shutdown") void shutdown();
  });
  process.on("disconnect", () => { void shutdown(); });
}
