import "dotenv/config";
import { serve } from "@hono/node-server";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config.js";
import { createLogger } from "./log.js";
import { createDb } from "./db/client.js";
import { createGraphClient } from "./channel/graph.js";
import { createRuntime } from "./runtime.js";

const config = loadConfig(process.env);
const log = createLogger(config.logLevel);

const db = createDb(config.dbPath);

// 全进程共享一个 ModelRuntime:凭证与模型目录只解析一次
const modelRuntime = await ModelRuntime.create();
const model = modelRuntime.getModel(config.modelProvider, config.model);
if (!model) {
  const available = modelRuntime
    .getProviders()
    .map((p) => p.id)
    .join(", ");
  throw new Error(
    `找不到模型 ${config.modelProvider}/${config.model}。\n` +
      `MODEL 写法:provider/模型id,例如 deepseek/deepseek-chat。\n` +
      `可用 provider:${available}`,
  );
}

if (!config.whatsapp.accessToken || !config.whatsapp.phoneNumberId) {
  log.warn("WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID 未配置,将无法发送消息");
}

const { app } = createRuntime({
  config,
  db,
  shopName: config.shopName,
  modelFor: () => ({ model, modelRuntime }),
  ...(config.adminPassword ? { adminPassword: config.adminPassword } : {}),
  modelLabel: `${config.modelProvider}/${config.model}`,
  graph: createGraphClient({
    accessToken: config.whatsapp.accessToken ?? "",
    phoneNumberId: config.whatsapp.phoneNumberId ?? "",
  }),
});

if (!config.adminPassword) {
  log.warn("ADMIN_PASSWORD 未配置,管理后台未挂载");
}

serve({ fetch: app.fetch, port: config.port }, (info) => {
  log.info(
    { port: info.port, model: `${config.modelProvider}/${config.model}`, db: config.dbPath },
    "ai-assistant listening — webhook at /webhook",
  );
});
