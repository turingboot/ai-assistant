/**
 * A self-declared OpenAI-compatible endpoint (vLLM, Ollama, one-api, an
 * in-house gateway, or any vendor exposing /v1/chat/completions).
 *
 * This is the project's normal way to configure a model. pi's catalog only
 * knows providers it ships; registering one here makes the endpoint a
 * first-class provider inside pi's ModelRuntime, so it reaches the brain
 * through pi's ordinary path — no second client, no branch in the turn loop.
 */
export interface OpenAiCompatProvider {
  /** provider id used in MODEL, e.g. `openai-compat/qwen3-32b` */
  providerId: string;
  /** OpenAI-compatible base URL, e.g. https://host/v1 */
  baseUrl: string;
  apiKey: string | undefined;
  contextWindow: number;
  maxTokens: number;
  /** Set for reasoning models so pi may map thinking levels. */
  reasoning: boolean;
  /** USD per 1M tokens; 0 when the operator has not declared a rate. */
  costInput: number;
  costOutput: number;
}

export interface AppConfig {
  port: number;
  logLevel: string;
  /** provider id,通常是自建端点的 openai-compat */
  modelProvider: string;
  /** 模型 id,如 qwen3-32b */
  model: string;
  /** Optional provider/model used only after the primary model fails. */
  fallbackModel: { modelProvider: string; model: string } | undefined;
  databaseUrl: string | undefined;
  shopName: string;
  adminUsername: string | undefined;
  adminPassword: string | undefined;
  openaiCompat: OpenAiCompatProvider | undefined;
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
  /** Optional local browser channel using a persistent LocalAuth session. */
  whatsappWeb?: {
    accountId: string;
    headless: boolean;
    executablePath?: string;
  };
  /** Optional self-hosted QR channel. The official Meta channel remains enabled. */
  evolution: {
    baseUrl: string;
    apiKey: string;
    instance: string;
    webhookToken: string;
    sendMinIntervalMs: number;
    breakerFailureThreshold: number;
    breakerCooldownMs: number;
  } | undefined;
}

type Env = Record<string, string | undefined>;

/**
 * MODEL 支持两种写法:
 *   "openai-compat/qwen3-32b"  → provider + 模型 id
 *   "qwen3-32b"                → 省略 provider 时按自建 OpenAI 兼容端点解析
 *
 * 没有默认模型:自建端点上的模型 id 无从猜测,所以 MODEL 是必填项。
 * 供 scripts/ 下的调试工具复用,确保它们与服务端认同一套写法。
 */
export function parseModel(raw: string): { modelProvider: string; model: string } {
  const slash = raw.indexOf("/");
  if (slash <= 0) return { modelProvider: DEFAULT_OPENAI_COMPAT_PROVIDER_ID, model: raw };
  return { modelProvider: raw.slice(0, slash), model: raw.slice(slash + 1) };
}

export const DEFAULT_OPENAI_COMPAT_PROVIDER_ID = "openai-compat";

function positiveInteger(env: Env, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${key} 必须是正整数,当前值: ${raw}`);
  }
  return value;
}

function nonNegativeNumber(env: Env, key: string): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${key} 必须是非负数字,当前值: ${raw}`);
  }
  return value;
}

/**
 * Read the optional OpenAI-compatible provider. `OPENAI_COMPAT_BASE_URL` is the
 * switch: absent means the feature is off entirely.
 *
 * Exported separately from loadConfig so scripts/ can register the same
 * provider without also demanding WhatsApp credentials they do not use.
 */
export function loadOpenAiCompatProvider(env: Env): OpenAiCompatProvider | undefined {
  const baseUrl = env.OPENAI_COMPAT_BASE_URL?.trim();
  if (!baseUrl) return undefined;

  const providerId = (env.OPENAI_COMPAT_PROVIDER_ID?.trim() || DEFAULT_OPENAI_COMPAT_PROVIDER_ID);
  // The id becomes the left half of MODEL, so a slash would make MODEL ambiguous.
  if (providerId.includes("/")) {
    throw new Error(`OPENAI_COMPAT_PROVIDER_ID 不能包含 "/",当前值: ${providerId}`);
  }
  return {
    providerId,
    baseUrl,
    apiKey: env.OPENAI_COMPAT_API_KEY,
    contextWindow: positiveInteger(env, "OPENAI_COMPAT_CONTEXT_WINDOW", 128_000),
    maxTokens: positiveInteger(env, "OPENAI_COMPAT_MAX_TOKENS", 8_192),
    reasoning: env.OPENAI_COMPAT_REASONING === "true",
    costInput: nonNegativeNumber(env, "OPENAI_COMPAT_COST_INPUT"),
    costOutput: nonNegativeNumber(env, "OPENAI_COMPAT_COST_OUTPUT"),
  };
}

function required(env: Env, key: string): string {
  const value = env[key];
  if (!value) {
    throw new Error(`缺少必需环境变量 ${key}(见 .env.example)`);
  }
  return value;
}

function optionalEvolutionConfig(env: Env): AppConfig["evolution"] {
  if (env.EVOLUTION_ENABLED !== "true") return undefined;

  const baseUrl = required(env, "EVOLUTION_BASE_URL").replace(/\/+$/u, "");
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    throw new Error(`EVOLUTION_BASE_URL 不是有效 URL,当前值: ${baseUrl}`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("EVOLUTION_BASE_URL 只支持 http/https");
  }

  const webhookToken = required(env, "EVOLUTION_WEBHOOK_TOKEN");
  if (webhookToken.length < 16) {
    throw new Error("EVOLUTION_WEBHOOK_TOKEN 至少 16 个字符");
  }
  return {
    baseUrl,
    apiKey: required(env, "EVOLUTION_API_KEY"),
    instance: required(env, "EVOLUTION_INSTANCE"),
    webhookToken,
    sendMinIntervalMs: positiveInteger(env, "EVOLUTION_SEND_MIN_INTERVAL_MS", 1_200),
    breakerFailureThreshold: positiveInteger(env, "EVOLUTION_BREAKER_FAILURE_THRESHOLD", 3),
    breakerCooldownMs: positiveInteger(env, "EVOLUTION_BREAKER_COOLDOWN_MS", 300_000),
  };
}

function optionalWhatsAppWebConfig(env: Env): AppConfig["whatsappWeb"] {
  if (env.WHATSAPP_WEB_ENABLED !== "true") return undefined;
  const accountId = env.WHATSAPP_WEB_ACCOUNT_ID?.trim() || "local";
  if (!/^[a-zA-Z0-9_-]{1,80}$/u.test(accountId)) {
    throw new Error("WHATSAPP_WEB_ACCOUNT_ID 只允许 1–80 位字母、数字、下划线和连字符");
  }
  return {
    accountId,
    headless: env.WHATSAPP_WEB_HEADLESS === "true",
    executablePath: env.WHATSAPP_WEB_EXECUTABLE_PATH?.trim() || undefined,
  };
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

  const adminUsername = env.ADMIN_USERNAME?.trim();
  const adminPassword = env.ADMIN_PASSWORD;
  if ((adminUsername && !adminPassword) || (!adminUsername && adminPassword)) {
    throw new Error("ADMIN_USERNAME 与 ADMIN_PASSWORD 必须同时配置");
  }
  if (adminUsername && adminPassword) {
    if (adminUsername.length < 10 || ["admin", "administrator", "root"].includes(adminUsername.toLowerCase())) {
      throw new Error("ADMIN_USERNAME 至少 10 个字符，且不能使用常见管理员用户名");
    }
    if (adminPassword.length < 20) {
      throw new Error("ADMIN_PASSWORD 至少 20 个字符");
    }
    if (adminPassword === adminUsername) {
      throw new Error("ADMIN_PASSWORD 不能与 ADMIN_USERNAME 相同");
    }
  }

  return {
    port,
    logLevel: env.LOG_LEVEL ?? "info",
    ...parseModel(required(env, "MODEL")),
    fallbackModel: env.FALLBACK_MODEL ? parseModel(env.FALLBACK_MODEL) : undefined,
    databaseUrl: env.DATABASE_URL,
    shopName: env.SHOP_NAME ?? "本店",
    adminUsername,
    adminPassword,
    openaiCompat: loadOpenAiCompatProvider(env),
    embedding,
    whatsapp: {
      verifyToken: required(env, "WHATSAPP_VERIFY_TOKEN"),
      accessToken: env.WHATSAPP_ACCESS_TOKEN,
      phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID,
      appSecret: env.WHATSAPP_APP_SECRET,
    },
    evolution: optionalEvolutionConfig(env),
    whatsappWeb: optionalWhatsAppWebConfig(env),
  };
}
