import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const minimalEnv = {
  WHATSAPP_VERIFY_TOKEN: "verify-me",
  MODEL: "openai-compat/qwen3-32b",
};

describe("loadConfig", () => {
  it("throws a clear error when WHATSAPP_VERIFY_TOKEN is missing", () => {
    expect(() => loadConfig({ MODEL: "openai-compat/qwen3-32b" })).toThrow(/WHATSAPP_VERIFY_TOKEN/);
  });

  it("requires MODEL — a self-hosted endpoint's model id cannot be guessed", () => {
    expect(() => loadConfig({ WHATSAPP_VERIFY_TOKEN: "verify-me" })).toThrow(/MODEL/);
  });

  it("applies defaults: port 3000, log level info", () => {
    const config = loadConfig(minimalEnv);
    expect(config.port).toBe(3000);
    expect(config.logLevel).toBe("info");
  });

  it("treats a bare model id as belonging to the OpenAI-compatible endpoint", () => {
    const config = loadConfig({ ...minimalEnv, MODEL: "qwen3-32b" });
    expect(config.modelProvider).toBe("openai-compat");
    expect(config.model).toBe("qwen3-32b");
  });

  it("parses an optional fallback model with the same provider/model syntax", () => {
    const config = loadConfig({ ...minimalEnv, FALLBACK_MODEL: "deepseek/deepseek-v4-pro" });
    expect(config.fallbackModel).toEqual({ modelProvider: "deepseek", model: "deepseek-v4-pro" });
  });

  it("parses PORT as a number and rejects non-numeric values", () => {
    expect(loadConfig({ ...minimalEnv, PORT: "8080" }).port).toBe(8080);
    expect(() => loadConfig({ ...minimalEnv, PORT: "not-a-port" })).toThrow(/PORT/);
  });

  it("passes through optional WhatsApp credentials when present", () => {
    const config = loadConfig({
      ...minimalEnv,
      WHATSAPP_ACCESS_TOKEN: "token-1",
      WHATSAPP_PHONE_NUMBER_ID: "12345",
      WHATSAPP_APP_SECRET: "secret-1",
    });
    expect(config.whatsapp.accessToken).toBe("token-1");
    expect(config.whatsapp.phoneNumberId).toBe("12345");
    expect(config.whatsapp.appSecret).toBe("secret-1");
  });

  it("leaves optional credentials undefined when absent (T0: handshake only)", () => {
    const config = loadConfig(minimalEnv);
    expect(config.whatsapp.accessToken).toBeUndefined();
    expect(config.whatsapp.appSecret).toBeUndefined();
    expect(config.evolution).toBeUndefined();
  });

  it("enables Evolution only with a complete, authenticated configuration", () => {
    const config = loadConfig({
      ...minimalEnv,
      EVOLUTION_ENABLED: "true",
      EVOLUTION_BASE_URL: "http://evolution.internal:8080/",
      EVOLUTION_API_KEY: "evolution-api-key",
      EVOLUTION_INSTANCE: "customer-service-qr",
      EVOLUTION_WEBHOOK_TOKEN: "webhook-token-at-least-16",
    });
    expect(config.evolution).toEqual({
      baseUrl: "http://evolution.internal:8080",
      apiKey: "evolution-api-key",
      instance: "customer-service-qr",
      webhookToken: "webhook-token-at-least-16",
      sendMinIntervalMs: 1_200,
      breakerFailureThreshold: 3,
      breakerCooldownMs: 300_000,
    });
    expect(() => loadConfig({ ...minimalEnv, EVOLUTION_ENABLED: "true" })).toThrow(/EVOLUTION_BASE_URL/);
    expect(() => loadConfig({
      ...minimalEnv,
      EVOLUTION_ENABLED: "true",
      EVOLUTION_BASE_URL: "http://evolution.internal:8080",
      EVOLUTION_API_KEY: "key",
      EVOLUTION_INSTANCE: "instance",
      EVOLUTION_WEBHOOK_TOKEN: "short",
    })).toThrow(/至少 16/);
  });

  it("requires a non-default admin username and strong password together", () => {
    const config = loadConfig({
      ...minimalEnv,
      ADMIN_USERNAME: "ops_7f3d19c2",
      ADMIN_PASSWORD: "A-strong-random-password-2026!",
    });
    expect(config.adminUsername).toBe("ops_7f3d19c2");
    expect(config.adminPassword).toBe("A-strong-random-password-2026!");

    expect(() => loadConfig({ ...minimalEnv, ADMIN_PASSWORD: "A-strong-random-password-2026!" })).toThrow(/同时配置/);
    expect(() => loadConfig({
      ...minimalEnv,
      ADMIN_USERNAME: "admin",
      ADMIN_PASSWORD: "A-strong-random-password-2026!",
    })).toThrow(/ADMIN_USERNAME/);
    expect(() => loadConfig({
      ...minimalEnv,
      ADMIN_USERNAME: "ops_7f3d19c2",
      ADMIN_PASSWORD: "too-short",
    })).toThrow(/ADMIN_PASSWORD/);
  });

  it("enables semantic indexing only with a complete embedding configuration", () => {
    const config = loadConfig({
      ...minimalEnv,
      EMBEDDING_API_URL: "https://embedding.example/v1/embeddings",
      EMBEDDING_API_KEY: "key",
      EMBEDDING_MODEL: "text-embedding-3-small",
      EMBEDDING_DIMENSION: "1536",
    });
    expect(config.embedding).toMatchObject({ model: "text-embedding-3-small", dimension: 1536 });
    expect(() => loadConfig({ ...minimalEnv, EMBEDDING_API_URL: "https://embedding.example/v1/embeddings" })).toThrow(/EMBEDDING/);
  });
});

it("enables a local browser channel with validated account identity", () => {
  expect(loadConfig({ ...minimalEnv, WHATSAPP_WEB_ENABLED: "true" }).whatsappWeb)
    .toEqual({ accountId: "local", headless: false, executablePath: undefined });
  expect(loadConfig({ ...minimalEnv, WHATSAPP_WEB_ENABLED: "true", WHATSAPP_WEB_HEADLESS: "true", WHATSAPP_WEB_ACCOUNT_ID: "desk-1" }).whatsappWeb)
    .toMatchObject({ accountId: "desk-1", headless: true });
  expect(() => loadConfig({ ...minimalEnv, WHATSAPP_WEB_ENABLED: "true", WHATSAPP_WEB_ACCOUNT_ID: "../other" })).toThrow(/WHATSAPP_WEB_ACCOUNT_ID/);
  expect(loadConfig(minimalEnv).whatsappWeb).toBeUndefined();
});
