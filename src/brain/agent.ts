/**
 * 受限客服大脑:每个客户(wa_id)一个 pi-agent（agent-core 循环）会话。
 *
 * 三条结构性约束(对应 SPEC §3.1 / FR7.4):
 *   1. 能力白名单 = 传入的 tools 即全集。noTools:"all" 关掉全部内建工具,
 *      再用 tools + customTools 只放行客服 tools（含 load_skill）。
 *   2. 系统提示由调用方完全提供（含 skill catalog）;本机 AGENTS.md /
 *      ~/.pi skills 不自动混入。场景剧本由 load_skill 按需拉取。
 *   3. 客户身份由调用方在构造工具时闭包注入,模型无从覆盖。
 */
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type InlineExtension,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export interface InitialConversationMessage {
  kind: "message";
  direction: "in" | "out";
  text: string;
  ts: number;
}

/** A completed tool call restored from the durable transcript. */
export interface InitialToolCall {
  kind: "tool";
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  result: string;
  isError: boolean;
  ts: number;
}

export type InitialConversationEntry = InitialConversationMessage | InitialToolCall;

export type BrainTool = ToolDefinition;

export interface CreateBrainSessionOptions {
  /** 客户 WhatsApp id,用于会话标识与日志 */
  waId: string;
  model: Model<string>;
  /** 模型运行时(生产:ModelRuntime.create();测试:faux runtime) */
  modelRuntime: ModelRuntime;
  /** 完整系统提示,替换 pi 自带的编码助手人设 */
  systemPrompt: string;
  /** 能力白名单:此数组即全集 */
  tools: BrainTool[];
  /** Only reviewed, code-owned extensions may enter a customer session. */
  extensionFactories?: InlineExtension[];
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  /** Completed customer conversation restored from the channel's durable store. */
  initialHistory?: readonly InitialConversationEntry[];
}

export interface BrainSession {
  waId: string;
  session: AgentSession;
  dispose(): void;
}

export async function createBrainSession(
  options: CreateBrainSessionOptions,
): Promise<BrainSession> {
  const {
    waId,
    model,
    modelRuntime,
    systemPrompt,
    tools,
    extensionFactories = [],
    thinkingLevel = "off",
    initialHistory = [],
  } = options;

  const settingsManager = SettingsManager.inMemory({
    // 压缩由我们自己在 T7 按历史轮数控制,避免两套机制打架
    compaction: { enabled: false },
    retry: { enabled: true, maxRetries: 2 },
  });

  // 关闭本机资源发现(本机 AGENTS.md / ~/.pi skills 都不混入)。
  // pi 只在 read 工具可用时才把 skills 段拼进 system,而这里没有 read;
  // 客服剧本一律走自己的 catalog(prompt.ts)+ load_skill tool,所以这里给空表。
  const resourceLoader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    settingsManager,
    // Customer sessions are hermetic. Pi still loads the reviewed inline
    // factories below, but never discovers machine/project extensions or other
    // coding-agent resources from disk.
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories,
    systemPromptOverride: () => systemPrompt,
  });
  await resourceLoader.reload();

  const sessionManager = SessionManager.inMemory();
  // Restored assistant turns carry no real provider accounting; zeroed usage
  // keeps the message shape valid without inventing token counts or cost.
  const restoredUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const assistantEnvelope = { api: model.api, provider: model.provider, model: model.id, usage: restoredUsage };

  for (const entry of initialHistory) {
    if (entry.kind === "tool") {
      // Providers reject a tool result without the call it answers, so the pair
      // is always replayed together: one assistant turn holding the call,
      // immediately followed by its result.
      sessionManager.appendMessage({
        role: "assistant",
        content: [{ type: "toolCall", id: entry.toolCallId, name: entry.toolName, arguments: entry.arguments }],
        ...assistantEnvelope,
        stopReason: "toolUse",
        timestamp: entry.ts,
      });
      sessionManager.appendMessage({
        role: "toolResult",
        toolCallId: entry.toolCallId,
        toolName: entry.toolName,
        content: [{ type: "text", text: entry.result }],
        isError: entry.isError,
        timestamp: entry.ts,
      });
      continue;
    }
    if (!entry.text.trim()) continue;
    if (entry.direction === "in") {
      sessionManager.appendMessage({ role: "user", content: entry.text, timestamp: entry.ts });
    } else {
      sessionManager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: entry.text }],
        ...assistantEnvelope,
        stopReason: "stop",
        timestamp: entry.ts,
      });
    }
  }

  const { session } = await createAgentSession({
    model,
    modelRuntime,
    thinkingLevel,
    // 双保险:先全关内建工具,再用显式白名单只放行自定义工具
    noTools: "all",
    tools: tools.map((tool) => tool.name),
    customTools: tools,
    resourceLoader,
    sessionManager,
    settingsManager,
  });

  return {
    waId,
    session,
    dispose: () => session.dispose(),
  };
}
