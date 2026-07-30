export interface AppConfig {
  port: number;
  logLevel: string;
  /** 模型 provider,如 anthropic / deepseek / openai */
  modelProvider: string;
  /** 模型 id,如 claude-opus-4-8 / deepseek-chat */
  model: string;
  databaseUrl: string | undefined;
  shopName: string;
  adminPassword: string | undefined;
  embedding: {
    apiUrl: string;
    apiKey: string | undefined;
    model: string;
    dimension: number;
  } | undefined;
  whatsapp: {
    verifyToken: string;
    accessToken: string | undefined;
    phoneNumberId: string | undefined;
    appSecret: string | undefined;
  };
}

type Env = Record<string, string | undefined>;

/** 未配置 MODEL 时的默认模型;scripts/ 下的调试工具复用同一个值。 */
export const DEFAULT_MODEL = "anthropic/claude-opus-4-8";

/**
 * MODEL 支持两种写法:
 *   "deepseek/deepseek-chat"   → provider + id
 *   "claude-opus-4-8"          → 省略 provider 时默认 anthropic
 *
 * 供 scripts/ 下的调试工具复用,确保它们与服务端认同一套写法。
 */
export function parseModel(raw: string): { modelProvider: string; model: string } {
  const slash = raw.indexOf("/");
  if (slash <= 0) return { modelProvider: "anthropic", model: raw };
  return { modelProvider: raw.slice(0, slash), model: raw.slice(slash + 1) };
}

function required(env: Env, key: string): string {
  const value = env[key];
  if (!value) {
    throw new Error(`缺少必需环境变量 ${key}(见 .env.example)`);
  }
  return value;
}

export function loadConfig(env: Env): AppConfig {
  const portRaw = env.PORT ?? "3000";
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`PORT 必须是 1–65535 的整数,当前值: ${portRaw}`);
  }

  const embeddingUrl = env.EMBEDDING_API_URL;
  const embeddingModel = env.EMBEDDING_MODEL;
  const embeddingDimensionRaw = env.EMBEDDING_DIMENSION;
  let embedding: AppConfig["embedding"];
  if (embeddingUrl || embeddingModel || embeddingDimensionRaw) {
    if (!embeddingUrl || !embeddingModel || !embeddingDimensionRaw) {
      throw new Error("EMBEDDING_API_URL, EMBEDDING_MODEL and EMBEDDING_DIMENSION must be configured together");
    }
    const dimension = Number(embeddingDimensionRaw);
    if (!Number.isInteger(dimension) || dimension <= 0 || dimension > 8192) {
      throw new Error("EMBEDDING_DIMENSION must be an integer between 1 and 8192");
    }
    embedding = { apiUrl: embeddingUrl, apiKey: env.EMBEDDING_API_KEY, model: embeddingModel, dimension };
  }

  return {
    port,
    logLevel: env.LOG_LEVEL ?? "info",
    ...parseModel(env.MODEL ?? DEFAULT_MODEL),
    databaseUrl: env.DATABASE_URL,
    shopName: env.SHOP_NAME ?? "本店",
    adminPassword: env.ADMIN_PASSWORD,
    embedding,
    whatsapp: {
      verifyToken: required(env, "WHATSAPP_VERIFY_TOKEN"),
      accessToken: env.WHATSAPP_ACCESS_TOKEN,
      phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID,
      appSecret: env.WHATSAPP_APP_SECRET,
    },
  };
}
