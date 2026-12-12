import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_OPENAI_COMPAT_PROVIDER_ID, loadConfig, loadOpenAiCompatProvider } from "../../src/config.js";
import { resolveModel } from "../../src/brain/model.js";

const minimalEnv = { WHATSAPP_VERIFY_TOKEN: "verify-me", MODEL: "openai-compat/qwen3-32b" };

describe("OpenAI-compatible provider config", () => {
  it("stays off until a base URL is given", () => {
    expect(loadOpenAiCompatProvider({})).toBeUndefined();
    expect(loadOpenAiCompatProvider({ OPENAI_COMPAT_API_KEY: "sk-x" })).toBeUndefined();
    expect(loadConfig(minimalEnv).openaiCompat).toBeUndefined();
  });

  it("applies defaults so only the base URL is mandatory", () => {
    const compat = loadOpenAiCompatProvider({ OPENAI_COMPAT_BASE_URL: "http://127.0.0.1:8000/v1" });
    expect(compat).toMatchObject({
      providerId: DEFAULT_OPENAI_COMPAT_PROVIDER_ID,
      baseUrl: "http://127.0.0.1:8000/v1",
      apiKey: undefined,
      reasoning: false,
      costInput: 0,
      costOutput: 0,
    });
    expect(compat!.contextWindow).toBeGreaterThan(0);
    expect(compat!.maxTokens).toBeGreaterThan(0);
  });

  it("rejects a provider id containing a slash, which would make MODEL ambiguous", () => {
    expect(() => loadOpenAiCompatProvider({
      OPENAI_COMPAT_BASE_URL: "http://x/v1",
      OPENAI_COMPAT_PROVIDER_ID: "a/b",
    })).toThrow(/OPENAI_COMPAT_PROVIDER_ID/u);
  });

  it("rejects non-positive limits rather than silently defaulting", () => {
    for (const key of ["OPENAI_COMPAT_CONTEXT_WINDOW", "OPENAI_COMPAT_MAX_TOKENS"]) {
      expect(() => loadOpenAiCompatProvider({ OPENAI_COMPAT_BASE_URL: "http://x/v1", [key]: "0" })).toThrow(key);
      expect(() => loadOpenAiCompatProvider({ OPENAI_COMPAT_BASE_URL: "http://x/v1", [key]: "abc" })).toThrow(key);
    }
    expect(() => loadOpenAiCompatProvider({ OPENAI_COMPAT_BASE_URL: "http://x/v1", OPENAI_COMPAT_COST_INPUT: "-1" }))
      .toThrow(/OPENAI_COMPAT_COST_INPUT/u);
  });

  it("is reachable through loadConfig with MODEL naming it", () => {
    const config = loadConfig({
      ...minimalEnv,
      MODEL: "vllm/qwen3-32b",
      OPENAI_COMPAT_BASE_URL: "http://127.0.0.1:8000/v1",
      OPENAI_COMPAT_PROVIDER_ID: "vllm",
      OPENAI_COMPAT_CONTEXT_WINDOW: "32768",
    });
    expect(config.modelProvider).toBe("vllm");
    expect(config.model).toBe("qwen3-32b");
    expect(config.openaiCompat).toMatchObject({ providerId: "vllm", contextWindow: 32768 });
  });
});

describe("OpenAI-compatible provider registration", () => {
  // These cases exercise local registration with pi's bundled model catalog.
  beforeAll(() => { vi.stubEnv("PI_OFFLINE", "1"); });
  afterAll(() => { vi.unstubAllEnvs(); });

  const compat = {
    providerId: "vllm",
    baseUrl: "http://127.0.0.1:8000/v1",
    apiKey: "sk-local",
    contextWindow: 32_768,
    maxTokens: 4_096,
    reasoning: false,
    costInput: 0,
    costOutput: 0,
  };

  it("makes an endpoint pi has never heard of resolvable", async () => {
    const resolved = await resolveModel({ modelProvider: "vllm", model: "qwen3-32b", openaiCompat: compat });
    expect(resolved.label).toBe("vllm/qwen3-32b");
    expect(resolved.model.id).toBe("qwen3-32b");
    expect(resolved.model.provider).toBe("vllm");
    expect(resolved.model.baseUrl).toBe(compat.baseUrl);
    // The whole point: it goes through pi's own OpenAI dialect, not a second client.
    expect(resolved.model.api).toBe("openai-completions");
    expect(resolved.model.contextWindow).toBe(32_768);
    expect(resolved.model.maxTokens).toBe(4_096);
  });

  it("counts as authenticated even with no API key, so key-less local endpoints start", async () => {
    // pi refuses to open a session against a provider it considers unauthenticated,
    // and a local vLLM/Ollama normally has no key to give.
    const { modelRuntime } = await resolveModel({
      modelProvider: "vllm",
      model: "qwen3-32b",
      openaiCompat: { ...compat, apiKey: undefined },
    });
    expect(modelRuntime.hasConfiguredAuth("vllm")).toBe(true);
  });

  it("sends the operator's key when one is configured", async () => {
    const { modelRuntime, model } = await resolveModel({
      modelProvider: "vllm",
      model: "qwen3-32b",
      openaiCompat: compat,
    });
    expect(modelRuntime.hasConfiguredAuth("vllm")).toBe(true);
    expect(await modelRuntime.getAuth(model)).toMatchObject({ auth: { apiKey: "sk-local" } });
  });

  it("registers only for the provider MODEL actually names", async () => {
    // A configured endpoint must not shadow or leak into a different provider.
    await expect(resolveModel({ modelProvider: "not-vllm", model: "qwen3-32b", openaiCompat: compat }))
      .rejects.toThrow(/找不到模型 not-vllm/u);
  });

  it("leaves providers pi already ships working when no endpoint is configured", async () => {
    const resolved = await resolveModel({ modelProvider: "openai", model: "gpt-4o" });
    expect(resolved.model.provider).toBe("openai");
  });
});
