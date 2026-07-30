/**
 * 模型解析:MODEL 字符串 → pi 的 ModelRuntime + Model。
 *
 * provider 目录与凭证解析全部由 pi 的 ModelRuntime 负责(见 AGENTS.md 的
 * agent 实现原则)。本文件不认识任何具体 provider,也不读任何 *_API_KEY:
 * 能用哪些 provider 完全取决于 pi 的 catalog 与它解析到的凭证。
 */
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";

export interface ModelSpec {
  /** provider id,如 anthropic / deepseek / openai */
  modelProvider: string;
  /** 模型 id,如 claude-opus-4-8 / deepseek-chat */
  model: string;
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
export async function resolveModel(spec: ModelSpec): Promise<ResolvedModel> {
  const modelRuntime = await ModelRuntime.create();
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
