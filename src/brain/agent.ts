/**
 * 受限客服大脑:每个客户(wa_id)一个 pi-agent 会话。
 *
 * 三条结构性约束在此落地(对应 SPEC §3.1 / FR7.4):
 *   1. 能力白名单 = 传入的 tools 即全集。noTools:"all" 关掉全部内建工具
 *      (read/bash/edit/write/grep/find/ls),再用 tools 显式列出允许的名字。
 *   2. 系统提示由调用方完全提供;ResourceLoader 的所有发现能力(技能、
 *      AGENTS.md、提示模板、扩展)一律置空,避免开发机上的文件混入客服人设。
 *   3. 客户身份由调用方在构造工具时闭包注入,模型无从覆盖。
 */
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ToolDefinition,
  loadSkillsFromDir,
} from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";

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
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
}

export interface BrainSession {
  waId: string;
  session: AgentSession;
  dispose(): void;
}

export async function createBrainSession(
  options: CreateBrainSessionOptions,
): Promise<BrainSession> {
  const { waId, model, modelRuntime, systemPrompt, tools, thinkingLevel = "off" } = options;
  const runtimeSkills = loadSkillsFromDir({
    dir: fileURLToPath(new URL("./skills", import.meta.url)),
    source: "customer-runtime",
  });

  const settingsManager = SettingsManager.inMemory({
    // 压缩由我们自己在 T7 按历史轮数控制,避免两套机制打架
    compaction: { enabled: false },
    retry: { enabled: true, maxRetries: 2 },
  });

  // 关闭一切基于文件系统的资源发现:客服进程不应受开发机/部署机上的
  // AGENTS.md、.pi/skills、扩展影响。
  const resourceLoader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    settingsManager,
    systemPromptOverride: () => systemPrompt,
    skillsOverride: (current) => ({ skills: runtimeSkills.skills, diagnostics: [...current.diagnostics, ...runtimeSkills.diagnostics] }),
    promptsOverride: (current) => ({ prompts: [], diagnostics: current.diagnostics }),
    agentsFilesOverride: () => ({ agentsFiles: [] }),
  });
  await resourceLoader.reload();

  const { session } = await createAgentSession({
    model,
    modelRuntime,
    thinkingLevel,
    // 双保险:先全关内建工具,再用显式白名单只放行自定义工具
    noTools: "all",
    tools: tools.map((tool) => tool.name),
    customTools: tools,
    resourceLoader,
    sessionManager: SessionManager.inMemory(),
    settingsManager,
  });

  return {
    waId,
    session,
    dispose: () => session.dispose(),
  };
}
