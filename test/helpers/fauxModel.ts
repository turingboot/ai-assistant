/**
 * 测试用假模型:基于 pi-ai 自带的 faux provider,让 agent 循环可确定性回放,
 * 无需 API key、无网络、无花费。脚本化「模型这一轮说什么/调什么工具」。
 *
 * createAgentSession 要的是 ModelRuntime(比 Models 多一组鉴权方法),
 * 这里在 Models 之上补齐 agent-session 实际调用的那几个方法。
 */
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export interface FauxBrainModel {
  model: Model<string>;
  modelRuntime: ModelRuntime;
  /** 按顺序设定模型每一轮的回应 */
  setScript(steps: AssistantMessage[]): void;
  /** 一轮纯文本回应 */
  text(text: string): AssistantMessage;
  empty(): AssistantMessage;
  /** 一轮工具调用回应 */
  toolCall(name: string, args: Record<string, unknown>): AssistantMessage;
  /** 模拟供应商请求失败 */
  error(message: string): AssistantMessage;
}

let seq = 0;

export function createFauxBrainModel(): FauxBrainModel {
  // provider id 必须每实例唯一,否则并发场景下多个假 provider 会互相覆盖响应队列
  const providerId = `faux-${++seq}`;
  const faux = fauxProvider({ provider: providerId, models: [{ id: "faux-model" }] });
  // faux provider 不带 auth,而 Models.stream() 会走 provider.auth.apiKey.resolve()
  const provider = Object.assign({}, faux.provider, {
    auth: {
      apiKey: {
        resolve: async () => ({ auth: { apiKey: "faux-key" } }),
        check: async () => ({ configured: true }),
      },
    },
  });
  const models = createModels();
  models.setProvider(provider as typeof faux.provider);

  // agent-session 调用的鉴权面:假 provider 永远「已配置鉴权」。
  const runtime = Object.assign(Object.create(models) as typeof models, models, {
    hasConfiguredAuth: () => true,
    isUsingOAuth: () => false,
    checkAuth: async () => ({ configured: true }),
    getAuth: async () => ({ auth: { apiKey: "faux-key" }, source: "faux" }),
    getAvailable: async (providerId?: string) => models.getModels(providerId),
    getAvailableSnapshot: () => models.getModels(),
    getError: () => undefined,
    getProviderAuthStatus: () => "configured",
    getCompatibilityRequestConfig: () => ({}),
    getRegisteredProviderConfig: () => undefined,
    getRegisteredProviderIds: () => [providerId],
    registerProvider: () => {},
    unregisterProvider: () => {},
  });

  return {
    model: faux.getModel(),
    modelRuntime: runtime as unknown as ModelRuntime,
    setScript(steps) {
      faux.setResponses(steps);
    },
    text(text) {
      return fauxAssistantMessage(fauxText(text));
    },
    empty() {
      return fauxAssistantMessage([]);
    },
    toolCall(name, args) {
      return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
    },
    error(message) {
      return fauxAssistantMessage([], { stopReason: "error", errorMessage: message });
    },
  };
}
