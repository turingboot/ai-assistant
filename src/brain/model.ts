/**
 * 模型解析:MODEL 字符串 → pi 的 ModelRuntime + Model。
 *
 * 常规配置是一个 OpenAI 兼容端点(见 config.ts 的 OpenAiCompatProvider),
 * 由下面的 registerOpenAiCompatProvider 声明给 pi。turn loop、工具调用、
 * 重试与流式仍然全归 pi;本文件不实现任何 provider 协议。
 */
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import type { OpenAiCompatProvider } from "../config.js";

export interface ModelSpec {
  /** provider id,通常是自建端点的 openai-compat */
  modelProvider: string;
  /** 模型 id,如 qwen3-32b */
  model: string;
  /** 可选的自建 OpenAI 兼容端点;providerId 与 modelProvider 相符时才注册 */
  openaiCompat?: OpenAiCompatProvider | undefined;
}

export interface ResolvedModel {
  model: Model<string>;
  modelRuntime: ModelRuntime;
  /** `provider/模型id`,用于日志与后台展示 */
  label: string;
}

/**
 * 创建全进程共享的 ModelRuntime 并取出目标模型。
 * 凭证与模型目录只解析一次,调用方应复用返回的 modelRuntime。
 */
export async function resolveModel(spec: ModelSpec, existingRuntime?: ModelRuntime): Promise<ResolvedModel> {
  const modelRuntime = existingRuntime ?? await ModelRuntime.create();
  registerOpenAiCompatProvider(modelRuntime, spec);
  const model = modelRuntime.getModel(spec.modelProvider, spec.model);
  if (!model) {
    const available = modelRuntime
      .getProviders()
      .map((provider) => provider.id)
      .join(", ");
    throw new Error(
      `找不到模型 ${spec.modelProvider}/${spec.model}。\n` +
        `MODEL 写法:provider/模型id,例如 deepseek/deepseek-chat。\n` +
        `可用 provider:${available}`,
    );
  }
  return {
    model,
    modelRuntime,
    label: `${spec.modelProvider}/${spec.model}`,
  };
}

/**
 * Teach pi about a self-hosted OpenAI-compatible endpoint.
 *
 * pi ships a catalog of known providers; anything else is unknown to `getModel`
 * until registered. `registerProvider` is pi's own extension point for exactly
 * this, so the endpoint becomes a real provider rather than a second code path:
 * the agent loop, tool calling, retries and streaming all stay pi's.
 *
 * Only the model named in MODEL is declared. Enumerating the endpoint's catalog
 * would mean an extra network call at boot for a session that can only ever use
 * one model, and many gateways do not implement /v1/models faithfully.
 *
 * `compat` is deliberately left unset: pi auto-detects OpenAI dialect quirks
 * (max_tokens vs max_completion_tokens, developer-vs-system role, …) from the
 * base URL, and guessing here would override a better answer.
 */
function registerOpenAiCompatProvider(modelRuntime: ModelRuntime, spec: ModelSpec): void {
  const compat = spec.openaiCompat;
  if (!compat || compat.providerId !== spec.modelProvider) return;

  modelRuntime.registerProvider(compat.providerId, {
    name: compat.providerId,
    baseUrl: compat.baseUrl,
    api: "openai-completions",
    // A local vLLM or Ollama usually accepts any bearer token, but pi reports a
    // provider with no key as unauthenticated and the session then refuses to
    // start. Send an inert placeholder so key-less endpoints work; anything
    // that does check credentials gets the real key the operator configured.
    apiKey: compat.apiKey || "not-required",
    models: [{
      id: spec.model,
      name: spec.model,
      api: "openai-completions",
      baseUrl: compat.baseUrl,
      reasoning: compat.reasoning,
      input: ["text"],
      // Rates are per 1M tokens and default to 0: a self-hosted endpoint has no
      // list price, and reporting a made-up one is worse than reporting none.
      cost: {
        input: compat.costInput,
        output: compat.costOutput,
        cacheRead: 0,
        cacheWrite: 0,
      },
      contextWindow: compat.contextWindow,
      maxTokens: compat.maxTokens,
    }],
  });
}
