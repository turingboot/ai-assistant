# pi-agent-core 使用现状深度调研

> 调研日期：2026-07-31  
> 分支语境：`feat/skills-tools-routing-new`  
> 依赖版本：`@earendil-works/pi-coding-agent@^0.80.10`、`@earendil-works/pi-ai@^0.80.10`  
> 原则来源：`AGENTS.md`「Agent Implementation Principle」、`docs/SKILLS-TOOLS-ROUTING.md`  
> 目的：回答「当前 agent 实现是否围绕 pi-agent-core」——不是口号核对，而是按 API、调用链、偏离点做证据化盘点。

---

## 0. 一句话结论

| 问题 | 答案 |
|------|------|
| 是否另起一套 LLM agent 框架？ | **否**。没有手写 tool-call 解析循环，也没有第二套 session runtime。 |
| 主路径是否围绕 pi？ | **是**。每个客户 turn 的核心是 pi 的 `AgentSession.prompt` / `followUp`。 |
| 是否「凡 pi 有的都用 pi」？ | **否**。核心骨架用 pi；extensions、`defineTool`、token/context 工具箱、skills 交付路径大量自研。 |
| 量化体感 | agent **骨架约 70–80% 贴 pi**；**cross-cutting 与渠道层约 50%+ 自研**（多数合理，部分未注释偏离原因）。 |

结构上始终是：

```text
WhatsApp / admin
  → channel / app
  → dispatch（debounce / 并发 / LRU）
  → runtime 薄封装
  → pi createAgentSession + AgentSession.prompt|followUp
  → customTools（业务）+ load_skill（剧本）
  → priceLint / format / Graph 发送
```

软策略在 system prompt + skills；硬能力（报价、取证、隔离、lint）在代码。这与 `SKILLS-TOOLS-ROUTING.md` 的 Skill-first 目标一致，也与 pi「编码助手内核」被裁成「客服会话内核」的用法一致。

---

## 1. 原则原文（对照基线）

`AGENTS.md` 要求：

> Build agent behavior out of what pi-agent-core already provides, plus its extension points. Do not hand-roll what pi ships.

并点名优先使用：

| 类别 | pi 机制 |
|------|---------|
| Session / turn | `createAgentSession`、`AgentSession`、`SessionManager`、`SettingsManager`、`ModelRuntime` |
| History | `SessionManager.appendMessage` / `buildSessionContext` |
| Tools | `ToolDefinition`、`defineTool` |
| Skills | `loadSkillsFromDir`、`stripFrontmatter`、`formatSkillsForPrompt` |
| Extensions | `InlineExtension`、`createExtensionRuntime`、`wrapRegisteredTool`、turn/tool/provider 事件 |
| Context | `estimateTokens`、`calculateContextTokens`、`findCutPoint`、`serializeConversation`（可不用 compaction） |

允许偏离，但**须在实现处注释：pi 有什么、为何不适用**。文档给出的标准范例是 `src/brain/skills/loader.ts`。

---

## 2. 依赖与导入面

### 2.1 包

```json
"@earendil-works/pi-coding-agent": "^0.80.10",
"@earendil-works/pi-ai": "^0.80.10"
```

`pi-coding-agent` 运行时导出约 **143** 个符号（含大量 TUI/selector 组件）。本仓库只消费其中极小子集。

### 2.2 生产代码 import 站点

| 文件 | 从 pi 引入的符号 |
|------|------------------|
| `src/brain/agent.ts` | `createAgentSession`、`DefaultResourceLoader`、`getAgentDir`、`SessionManager`、`SettingsManager`、`AgentSession`、`ToolDefinition`；`Model` / `ModelRuntime` 类型 |
| `src/brain/model.ts` | `ModelRuntime`、`Model` |
| `src/brain/skills/loader.ts` | `loadSkillsFromDir`、`stripFrontmatter` |
| `src/runtime.ts` | 仅类型：`Model`、`ModelRuntime` |
| `src/index.ts` | 通过 runtime / model 间接使用（进程级 `ModelRuntime.create()`） |

### 2.3 测试 import

| 文件 | 用途 |
|------|------|
| `test/helpers/fauxModel.ts` | `pi-ai` 的 `fauxProvider` / `fauxAssistantMessage` / `fauxToolCall` 等，确定性回放 agent 循环 |

### 2.4 明确未使用、但原则点名的 pi API

在 `src/` 中 **零引用**：

- `defineTool`
- `formatSkillsForPrompt`
- `buildSessionContext`（回灌用手写 `appendMessage` 循环，合理）
- `createExtensionRuntime` / `discoverAndLoadExtensions` / `wrapRegisteredTool(s)`
- 全部 turn/tool/provider 事件类型用法
- `estimateTokens` / `calculateContextTokens` / `findCutPoint` / `serializeConversation` / `compact`
- pi 内建 coding tools（`createReadTool` 等）— 由 `noTools: "all"` 刻意关闭

---

## 3. 主路径：每一层谁在干活

### 3.1 端到端调用链

```text
Meta webhook
  src/app.ts          验签、去重、恒 200、异步投递
  src/dispatch/*      同客户串行、跨客户限流、debounce 合并、LRU session
  src/runtime.ts      brainFor：建 session、prompt 前后护栏、lint、落库
  src/brain/agent.ts  createAgentSession → AgentSession
  pi agent loop       调模型、解析 tool call、执行 customTools、多步直到文本回复
  src/brain/tools/*   业务工具（报价/检索/转人工/load_skill）
  src/dispatch/priceLint.ts   出站金额护栏
  src/channel/sender.ts       窗口守卫、WhatsApp 格式、分段发送
```

**agent 语义的唯一执行引擎是 pi。** `runtime.ts` 不解析 tool JSON，不拼 OpenAI messages 数组去直调厂商 SDK。

### 3.2 Session 构造（`src/brain/agent.ts`）

刻意配置：

| 项 | 设置 | 意图 |
|----|------|------|
| `noTools: "all"` | 关掉 pi 内建 read/bash/edit… | 客户会话不能碰本机文件系统/shell |
| `tools` + `customTools` | 仅白名单 7 个电商工具 | 能力全集 = 代码数组 |
| `systemPromptOverride` | 全量替换 pi 编码助手人设 | 客服人设来自 `prompt.ts` |
| `skillsOverride` → 空 | 不加载 `~/.pi` / 本机 skills | 防泄漏 |
| `agentsFilesOverride` → 空 | 不注入仓库 `AGENTS.md` | 防泄漏 |
| `SessionManager.inMemory()` | 不写 pi 文件 session | 避免与 `messages` 表双写 |
| `compaction: { enabled: false }` | 关闭模型摘要压缩 | 确定性 + 费用；上下文自管 |
| `retry: { enabled: true, maxRetries: 2 }` | 用 pi 的请求重试 | 供应商失败由 pi 处理 |

历史回灌：对 `initialHistory` 循环调用 `sessionManager.appendMessage`（user 纯文本 / assistant 带最小 usage 占位）。**只回灌对话文本，不回灌工具结果**——价格 lint 只认本轮 `get_quote`，此性质被保留。

### 3.3 Turn 驱动（`src/runtime.ts`）

生产路径核心片段语义：

1. 若内存消息条数 ≥ `CONTEXT_MESSAGE_LIMIT` → dispose + 从 DB 重建 session（再回灌）  
2. `await brain.session.prompt(text)` —— **整轮 agent 循环在 pi 内完成**  
3. 从 `brain.session.agent.state.messages` 取本轮 assistant 文本  
4. 空回复 → `session.followUp(…)` 再要一次  
5. 价格 lint 失败 → 最多两次合规 `followUp`，仍失败则确定性安全话术 + 转人工  

`followUp` 在 dispatcher 侧也用于「同客户 turn 进行中又来新消息」的排队（对接 pi，而不是新开第二个 turn）。

### 3.4 模型解析（`src/brain/model.ts`）

- `ModelRuntime.create()` 一次解析 provider 目录与凭证  
- `getModel(provider, id)` 取模型  
- 本仓库不为 pi 已内置的 provider 读任何 `*_API_KEY`;自建 OpenAI 兼容端点的 key 也只是交给 pi 的 `registerProvider`,不自行发请求  

测试用 `test/helpers/fauxModel.ts` 搭在 pi-ai faux provider 上，保证 agent 循环可无网确定性测。

---

## 4. Skills：半 pi、半自研（有文档的偏离）

### 4.1 已用 pi

- `loadSkillsFromDir({ dir, source })` 扫 `src/brain/skills/*`  
- `stripFrontmatter` 去 YAML frontmatter  

### 4.2 自研交付

pi 默认：把 skill 以**文件路径**暴露给模型，靠 `read` 工具读正文。  
本渠道：`noTools: "all"` → **没有 `read`**。

因此：

| 机制 | 实现 |
|------|------|
| Catalog | 自研 `formatSkillCatalog`（未用 `formatSkillsForPrompt`） |
| 加载 | 工具 `load_skill` 返回 playbook 正文 |
| 缓存 | 进程内 `listCustomerSkills` 缓存 |

`loader.ts` 文件头注释完整说明了「pi 做什么 / 为何本地做 delivery」——这是全仓**最符合偏离规范**的一处。

### 4.3 与 Skill-first 文档的关系

`docs/SKILLS-TOOLS-ROUTING.md` 定义：

- 意图 / 语种 / 回复 / 多轮 → system + skills（提示词）  
- 取证 / 报价 / 安全 → tools + 结构代码  

当前 skill 目录：

- `conversation` / `pricing` / `product-facts` / `quality-coa` / `knowledge-rag` / `handoff`  

均通过 `load_skill` 进入模型上下文，**不是** pi 内建 skill 挂载路径。策略上仍然是「skill-first + pi 循环」，只是 skill 总线换了运输方式。

---

## 5. Tools：形态贴 pi，声明方式未贴原则

### 5.1 注册方式

`createCustomerTools` 返回 `BrainTool[]`，即 `ToolDefinition[]`，交给：

```text
createAgentSession({ customTools: tools, tools: tools.map(t => t.name), noTools: "all" })
```

执行、参数校验、tool result 写回会话，均由 **pi agent 循环**完成。

### 5.2 工具全集（7 个）

| 工具 | 职责 |
|------|------|
| `load_skill` | 拉 playbook 文本 |
| `search_products` | 词法 + 可选语义检索 |
| `get_product_details` | 单品详情 |
| `lookup_verified_fact` | COA/事实类核验 |
| `retrieve_knowledge` | 知识库检索 |
| `escalate_to_human` | 转人工（闭包注入 `wa_id`） |
| `get_quote` | 唯一报价入口 → 规则引擎 |

### 5.3 与原则的差距

原则要求：`defineTool` 做参数与 detail 推断。  
现状：手写对象字面量：

```ts
{
  name, label, description,
  parameters: Type.Object({ … }),  // typebox
  execute: async (id, params) => ({ content, details })
}
```

类型上仍是 pi 的 `ToolDefinition`，**运行时兼容**；但未享受 `defineTool` 的声明式推断。  
属于「轻偏离」：可改可不改，改了更贴 AGENTS 字面。

### 5.4 身份与价格（结构，非 pi）

- `wa_id` 在 `createCustomerTools({ waId })` 闭包注入，工具参数无身份字段  
- 价格数字只能来自 `get_quote` → `domain/quote` 规则引擎  
这两条是**产品不变量**，与用不用 pi 无关，且不能下放到模型。

---

## 6. 历史与上下文：pi 承载，边界自研

### 6.1 持久真源

| 层 | 实现 |
|----|------|
| 磁盘/DB | PostgreSQL `messages` / `conversations` |
| 运行时 | pi `SessionManager.inMemory()` |
| 回灌 | `getCompletedConversationHistory` → `appendMessage` |

设计选择：**不启用 pi 文件 session**，避免与 `messages` 双写。这与渠道「异步 WhatsApp + 可审计落库」匹配，属合理偏离（`agent.ts` / design doc 有说明）。

### 6.2 裁剪策略（自研，未用 pi context API）

`src/domain/postgres/conversations.ts`：

- 业务窗口：最后一条成功 outbound 起向前 **24h**  
- 条数：`CONTEXT_MESSAGE_LIMIT = 20`  
- 字符：`CONTEXT_CHARACTER_LIMIT = 12_000`  
- 不以孤立 assistant 开头  

`runtime.ts` 热路径：内存 `conversationMessageCount >= 20` 则重建 session 再回灌。

**未使用** `estimateTokens` / `findCutPoint` / `serializeConversation`。  
注释意图：不要 pi compaction 的「再调一次模型做摘要」。确定性截断是刻意的；是否应用 pi 的纯函数 token 估计则**尚未评估落地**。

### 6.3 Compaction

`SettingsManager.inMemory({ compaction: { enabled: false } })`。  
原则允许「不用模型 compaction，仍可用纯函数 context 工具」——后半句目前空缺。

---

## 7. Extensions：原则重点，代码空白

原则把 extensions 写成 cross-cutting 的首选路径（turn 开始/工具调用/工具结果/agent 结束/发请求前）。

**现状：全仓无 extension 注册，无 `createExtensionRuntime`。**

本应由 extension 候选的行为，实际堆在 `runtime.ts` 胶水里：

| 行为 | 当前位置 | 是否必须自研 |
|------|----------|--------------|
| 空 assistant 文本再 followUp | `lastAssistantOutcomeWithEmptyRetry` | pi retry 只管请求失败，不管「成功但空」→ 需自研或 extension |
| 价格 lint 失败后合规 rewrite | `recoverBlockedPriceReply` | 渠道合规，pi 无此语义 → 适合 extension 或保持 runtime |
| 从 messages 抽本轮 tool 输出做 lint | `toolOutputsSince` / `quoteToolOutputsSince` | 读 pi state，逻辑自研合理 |
| 超长上下文 dispose+重建 | `conversationMessageCount` 分支 | 可用 pi context API 辅助，决策仍可自研 |

评价：

- **不是**「绕过 pi 自己跑模型」  
- **是**「没用 pi 的外围插件总线，把横切逻辑写成 runtime 私有函数」  
- 与 AGENTS「Prefer an extension over bespoke wiring」有差距  

---

## 8. 明确不属于 pi、也不应塞进 pi 的层

这些经常被误判为「agent 自研」，实际是**渠道 / 业务 / 合规**：

| 模块 | 职责 | 为何不该进 pi |
|------|------|----------------|
| `channel/*` | 验签、去重、Graph、窗口 | Meta 协议 |
| `dispatch/*` | debounce、PQueue、LRU、打字延迟 | 多租户调度 |
| `dispatch/priceLint.ts` | 出站金额白名单 | 合规硬拦 |
| `domain/quote.ts` 等 | 阶梯价、产品、FAQ、知识 | 业务真源 |
| `admin/*` | 运营后台 | 人机界面 |
| `formatForWhatsApp` | 表现层 | 渠道呈现 |

Skill-first 文档已要求：软策略退出 `runtime.ts` 硬编码。2026-07-29 后，正则意图路由 / 固定三语捷径等已清理；**残留在 runtime 的是护栏与恢复，不是业务话术主路径**。

### 8.1 一处应点名的残留：语种正则

清理并不彻底，且 `runtime.ts` 内部对此自相矛盾。主回复路径上有一条明确禁令（`runtime.ts:209-211`）：

> Language selection belongs to the Pi Agent prompt. **Do not use a keyword classifier here**: it cannot reliably distinguish English, Spanish, Portuguese, French, or other Latin-script languages.

而同一文件的 `detectCustomerLanguage`（`runtime.ts:471`）正是一个西/英关键词表 + 正则的语种分类器，经 `safeSpecificationClarification`（`:458`）服务于价格 lint 两次改写都失败后的兜底话术（`:455`）。

按本文的分类这**不算越线**——它在恢复路径而非话术主路径，禁令针对的也确实是主路径。但两者共处一文件，注释只说了"这里不要用"，没说"那里为什么可以用"：兜底话术必须在不调模型的前提下选语种，这才是它豁免的真正理由，而这条理由没有写在实现处。按 AGENTS.md「偏离须在实现处注释 pi 有什么、为何不适用」的标准，这是一处**未注明理由的偏离**，也是 §12.2 所说 runtime 横切逻辑堆积的具体样本。

---

## 9. 对照表：原则项 vs 代码

| AGENTS 条目 | 状态 | 证据 / 说明 |
|-------------|------|-------------|
| Session / turn loop 用 pi | **已落地** | `createAgentSession` + `prompt`/`followUp` |
| Retry / thinking 用 settings | **已落地** | `SettingsManager` retry；thinkingLevel 参数 |
| History 用 `appendMessage` | **已落地** | `agent.ts` 回灌循环 |
| 不手拼 LLM message 数组直调模型 | **已落地** | 无第二套 chat completions 路径 |
| Tools 类型为 `ToolDefinition` | **已落地** | `BrainTool = ToolDefinition` |
| Tools 用 `defineTool` | **未落地** | 手写对象字面量 |
| Skills 发现用 pi | **已落地** | `loadSkillsFromDir` |
| Skills 解析 frontmatter 用 pi | **已落地** | `stripFrontmatter` |
| Skills 用 `formatSkillsForPrompt` | **未落地** | 自研 catalog（有原因） |
| Skills 交付适配无 `read` 通道 | **有意偏离** | `load_skill` + 文件头注释 |
| Extensions 做横切 | **未落地** | runtime 私有函数 |
| Context 纯函数 | **未落地** | 条数/字符自研 |
| Compaction | **刻意关闭** | 费用与确定性 |
| 文件 session 持久化 | **刻意不用** | DB 为真源 |

---

## 10. 文件级职责图

```text
src/brain/
  agent.ts       ★ pi session 工厂（最核心）
  model.ts       ★ ModelRuntime 解析
  prompt.ts      · 系统提示拼装（非 pi API，策略层）
  skills/
    loader.ts    ★/· pi 发现 + 本地交付
    */SKILL.md   · 剧本内容
  tools/
    index.ts     · ToolDefinition 业务实现（由 pi 调度）

src/runtime.ts   · 对 pi session 的渠道封装 + 护栏 + 恢复
src/dispatch/    · 调度（非 agent 循环）
src/channel/     · 传输
src/domain/      · 业务数据与规则

test/helpers/fauxModel.ts  ★ pi-ai faux 支撑确定性测试
```

图例：`★` 直接依赖 pi API · `·` 业务/渠道层

---

## 11. 与「手搓 agent」的边界（防误判）

下列代码**看起来像 agent 逻辑**，但**不是**第二套 agent runtime：

1. **从 `agent.state.messages` 倒序找最后一条 assistant 文本**  
   - 读的是 pi 的 state，不是自建 transcript  
2. **合规 / 空回复 `followUp`**  
   - 仍调用 pi 的 followUp，只是触发条件自研  
3. **`conversationMessageCount`**  
   - 对 pi messages 做投影计数，用于何时重建 session  
4. **tool 内的检索/规则**  
   - 标准 tool execute 体；任何 agent 框架都会有  

**真正的红线**（本仓库未越线）：

- 自己维护 `messages[]` 并 `fetch(openai/chat/completions)`  
- 自己解析 `tool_calls` 再循环  
- 用正则主路径替代模型选 skill/tool（历史债务已清）

---

## 12. 风险与技术债

### 12.1 低风险（合理）

- 关 compaction、关文件 session、关内建 tools  
- skill 改 `load_skill` 交付  
- 价格 lint 在 pi 外硬拦  

### 12.2 中风险（可维护性）

- **横切逻辑集中在 `runtime.ts`**：空回复、价格恢复、语言相关辅助、tool 输出抽取，文件持续变厚。具体样本见 §8.1：语种正则与禁用语种正则的注释同处一文件，豁免理由未落在实现处  
- **未用 extensions**：后续每加一种「turn 后处理」更可能继续堆 runtime，而不是插件点  
- **`defineTool` 未用**：工具声明风格与 pi 生态示例不一致，新工具 copy-paste 易漂移  

### 12.3 上下文与成本

- 条数/字符截断与真实 token 弱相关；长工具链消息计数方式与模型上下文不完全同构  
- 未用 `estimateTokens`，极端长单条消息时截断可能偏松或偏紧  
- **热路径上这个偏差有具体量级。** `runtime.ts` 用 `conversationMessageCount >= CONTEXT_MESSAGE_LIMIT`(20) 决定何时 dispose 并重建 session，而该函数（`runtime.ts:418-426`）只计 `user` 与含 text block 的 `assistant` 消息，**明确排除 `toolResult`**。于是「一轮调了 8 个工具」与「一轮直接回话」对计数器完全等价，真实 token 却可能差一个数量级——检索类工具返回的知识片段正是最占上下文的部分。计数器因此系统性低估重工具轮次的上下文占用，这是 §14 P2 改用 `estimateTokens` 的最强论据，也是先于 `findCutPoint` 该动的一处。  

### 12.4 测试覆盖面

- faux 路径覆盖 agent 循环与工具脚本，质量高  
- extension 缺失 ⇒ 没有「插件契约」测试，护栏行为绑在 runtime 集成测试上  

---

## 13. 成熟度评分（主观，便于对齐预期）

| 维度 | 分（1–5） | 说明 |
|------|-----------|------|
| 核心 turn 是否 pi | 5 | 唯一执行引擎 |
| 与 AGENTS 字面一致度 | 3 | 核心够，周边 API 空缺 |
| 有意偏离是否注释 | 4 | skills loader 优秀；部分 runtime 仅有短注 |
| Skill-first 达成度 | 4–5 | 软策略在 prompt/skills；硬能力在 tools/代码 |
| Extension 化横切 | 1 | 几乎未开始 |
| 可演进性 | 3 | 能加功能，但 runtime 有变「上帝文件」趋势 |

**综合：生产形态是「pi-cored agent + 厚渠道壳」，不是「pi 全家桶示范工程」。**

---

## 14. 若要对齐原则：建议优先级

不要求立刻全改；按收益排序：

### P0 — 文档与边界（低成本）

1. 在 `runtime.ts` 护栏函数旁补注释：pi 的 retry/compaction 覆盖什么、不覆盖什么。  
2. 本文件作为 onboarding：改 brain 前先读 §9 对照表。  

### P1 — 声明与可观测（中成本）

3. 工具逐步改为 `defineTool`。  
4. 评估把「本轮 tool 输出采集 + lint 触发」迁到 `ToolResultEvent` / `AgentEndEvent` extension，runtime 只保留 send 决策。  

### P2 — 上下文（中成本，需压测）

5. 裁剪前用 `estimateTokens` / `findCutPoint` 替代纯条数启发（仍禁用模型 compaction）。理由见 §12.3：现有计数器排除工具结果，对重工具轮次系统性低估。  
6. 明确「工具消息是否计入窗口」与 pi `buildSessionContext` 语义对齐——与第 5 条是同一个问题的两面，宜一起做。  

### P3 — 不必做

7. 不要为了「更 pi」而打开客户 session 的 `read`/bash。  
8. 不要启用 pi 文件 session 与 DB 双写。  
9. 不要把报价规则或价格 lint 放进 prompt-only。  

---

## 15. 最终判断（给评审用）

1. **是的，agent 实现是围绕 pi-agent-core 的**——会话、模型、tool 循环、历史写入 API、skills 发现都站在 pi 上。  
2. **不是「全面拥抱 pi 扩展面」**——extensions、defineTool、context 纯函数、formatSkillsForPrompt 基本空窗。  
3. **自研集中在渠道适配与合规**，不是自研 agent 内核；这与 WhatsApp 电商客服约束匹配。  
4. **最大架构张力**在 `runtime.ts`：它既是 pi 的合格宿主，也是横切逻辑的堆积点；若继续加「turn 后处理」，应优先 extension，而不是继续加私有 async 函数。  
5. 与 `SKILLS-TOOLS-ROUTING.md` 一致：策略在提示词，能力在 tools，循环在 pi——**三条都成立**。

---

## 16. 关键文件索引

| 路径 | 角色 |
|------|------|
| `AGENTS.md` | 原则 |
| `docs/SKILLS-TOOLS-ROUTING.md` | Skill-first 方案与清理记录 |
| `docs/DESIGN-REVIEW-2026-07-29.md` | 历史回灌 / 上下文设计 |
| `src/brain/agent.ts` | pi session 工厂 |
| `src/brain/model.ts` | ModelRuntime |
| `src/brain/skills/loader.ts` | skills 发现 + 有意偏离范例 |
| `src/brain/tools/index.ts` | 工具全集 |
| `src/brain/prompt.ts` | system 策略 |
| `src/runtime.ts` | 宿主 + 护栏 + 恢复 |
| `src/dispatch/dispatcher.ts` | 调度与 followUp 衔接 |
| `src/domain/postgres/conversations.ts` | 持久历史与裁剪常量 |
| `test/helpers/fauxModel.ts` | pi-ai faux 测试底座 |

---

## 17. 调研方法（可复现）

1. 枚举 `package.json` 中 pi 依赖版本。  
2. `import * as pi from "@earendil-works/pi-coding-agent"` 列出导出，与 `src/` grep 求交。  
3. 从 `createBrainSession` / `session.prompt` 反向追调用链到 webhook 与 admin chat。  
4. 对照 `AGENTS.md` 六类机制逐项打「已用 / 未用 / 有意偏离」。  
5. 对照 `SKILLS-TOOLS-ROUTING.md` 检查是否仍存在「代码主路径写死话术」（本调研时主路径已清除）。  

*本文件为工程现状快照，不替代 SPEC；实现变更后应更新 §9 对照表与 §13 评分。*
