# Skills / 提示词驱动方案（Skill-first）

> 状态：**已全量落地（Phase 0–3），2026-07-29 完成残留清理** — 分支 `feat/skills-tools-routing`。  
> 关联：`docs/SPEC.md`、`src/brain/*`、`src/runtime.ts`、`src/admin/server.ts`。  
> 早期 pi/FAQ 决策底稿见 `docs/archive/ARCHITECTURE.md`。  

## 目标

| 能力 | 由谁控制 | 不由谁控制 |
|------|----------|------------|
| 意图理解（任意语种） | **模型** | 服务端词表/正则 |
| 调哪些 tools、怎么调 | **Skills（剧本）** | 硬编码 if/else 主路径 |
| **回复策略**（语气、长短、是否列举、如何转述） | **System + Skills 提示词** | `runtime.ts` 写死中/英/西模板 |
| **多轮策略**（缺槽追问、确认后再报价、跟进上下文） | **System + Skills 提示词** | 代码状态机拼固定话术 |
| 查库 / 报价 / 转人工 | **Tools** | Skill 正文里的假数据 |
| 价格不可编造、工具沙箱、会话隔离 | **代码结构** | 仅靠提示自觉 |

一句话：

> **软策略（意图、语种、回复、多轮）全部提示词可控；硬能力（取证、报价、安全边界）才写代码。**

---

## 1. 否定的做法

### 1.1 服务端正则意图 + 裁工具

`resolveIntent(/多少钱|price|COA…/)` → 不灵活、多语言崩溃。**已否定并回退。**

### 1.2 写死的回复 / 多轮策略（现状债务）

`src/runtime.ts` 里大量模式属于「策略写死在代码」，与目标冲突，**应逐步退出主路径**：

| 现状 | 问题 |
|------|------|
| `localizedText({ zh, en, es })` 固定三语话术 | 第 4 种语言直接挂；改话术要改代码发版 |
| `isSimpleGreeting` / `isPriceQuestion` / `isBulkCatalogRequest` 等正则 | 意图词表化 |
| `routePriceInquiry` / `routeQualityInquiry` / `routeReportInquiry` 直接返回字符串 | **绕过模型**，回复策略无法用提示词调 |
| `bulkPriceGuidance` / `clarificationFallback` / `productClarification` | 多轮追问话术写死 |
| `withConversationContext` 往 user 消息塞内部上下文 | 可保留「事实上下文注入」，但**话术指令**应进 prompt/skill，而不是每种场景一段中文硬编码 |

**原则：业务捷径若暂时保留，只能是可选加速，不能当架构中心；默认主路径应是 pi agent + 提示词/skills + tools。**

> 2026-07-29 收尾：上表所列模式在 `src/` 已全部删除（含只剩测试引用的死代码：
> `withPriceFollowUpContext` / `resolveQuoteText` / `isPriceQuestion` /
> `resolveQualityReportText` 的问法词表 `QUALITY_QUERY_FIELDS`）。

---

## 2. 分层

```
┌─────────────────────────────────────────────────────────┐
│  System prompt（全局，可配置/可版本化）                      │
│  · 人设、价格铁律、跟随客户语言                              │
│  · 回复总策略：短、像 WhatsApp、不暴露内部机制                 │
│  · 多轮总策略：缺信息只追问缺失项、不重复已确认内容等            │
│  · Skill catalog +「业务问题先 load_skill」                  │
└─────────────────────────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────┐
│  Skills（场景剧本，load_skill 按需加载）                     │
│  · 本场景：调哪些 tools、槽位、禁止项                         │
│  · 本场景回复策略：如何转述 tool 结果、多匹配怎么问             │
│  · 本场景多轮：缺批号/数量时下一句问什么（描述策略，不写死语种）  │
└─────────────────────────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────┐
│  模型 (pi agent 循环)                                     │
│  · 理解任意语种意图 · 选 skill · 调 tools · 按策略生成回复    │
│  · 会话历史自然承载多轮（同一 wa_id 的 AgentSession）         │
└─────────────────────────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────┐
│  Tools（唯一取证）                                         │
│  load_skill | get_quote | search_* | lookup_* | escalate   │
│  返回事实数据；不负责「用哪种语言怎么说」                      │
└─────────────────────────────────────────────────────────┘
```

---

## 3. 提示词控制什么

### 3.1 回复策略（Reply strategy）— 进 System / Skills，不进代码模板

用提示词描述，**不要**为每种语言写死句子：

| 策略项 | 提示词示例（语种中立） |
|--------|------------------------|
| 语种 | Reply in the customer’s current language; follow if they switch. |
| 长度 | Prefer short WhatsApp turns; one clear ask per message. |
| 转述 | Paraphrase tool facts; never invent numbers not in tool results. |
| 列举 | Don’t dump full catalogs; ask which SKU/spec first. |
| 内部词 | Never say FAQ, knowledge base, tool, skill to the customer. |
| 议价 | Stay polite; do not change price from get_quote. |
| 兜底 | If no verified data: say you need to confirm with the team (wording free, meaning fixed). |

运营改语气、改「一次问几个问题」→ **改 markdown / 后台配置的 system 片段**，不改 TypeScript。

### 3.2 多轮策略（Multi-turn strategy）— 进 System / Skills，不进状态机话术表

| 策略项 | 提示词控制 | 代码只做 |
|--------|------------|----------|
| 缺数量再报价 | Skill：缺 quantity 先问 quantity，再 get_quote | Session 保留历史 messages |
| 缺批号再报 COA | Skill：多 batch 时先要 batch_no | Tool 返回「多批次」事实 |
| 客户只回「20 件」 | Skill：结合上文产品继续报价 | 历史里已有产品上下文 |
| 换话题 | Skill/system：以最新用户意图为准 | 不强制话题状态机 |
| 确认后再报 | Skill：多匹配时只请确认 SKU，确认前不报价 | Tool 返回多行候选 |

**多轮的「记忆」= pi 会话历史 +（可选）极薄的服务端事实缓存（已选 SKU、已报价格数字）。**  
**多轮的「怎么说下一句」= 提示词，不是 `localizedText`。**

### 3.3 配置形态（灵活、可运营）

推荐三层可编辑文本（均不依赖语种分支代码）：

```text
1. System base          — prompt.ts 或 DB settings（shop 人设、铁律、全局回复/多轮）
2. Skill catalog        — 各 skill description（常驻）
3. Skill body           — load_skill 拉取的完整剧本（场景级回复+多轮+tools）
```

可选：Admin 编辑「全局回复策略」「全局多轮策略」两段 markdown，拼进 system——**仍然是提示词，不是正则表。**

---

## 4. Skills 与 `load_skill`

### 4.1 为何需要 skill

System 只放全局策略；场景细节（报价 / COA / 知识库）放 skill，避免 system 膨胀，并支持按需加载。

### 4.2 `load_skill`（受控 tool，代替通用 `read`）

- 参数：`name`  
- 返回：该 skill 正文  
- 仅允许 `src/brain/skills/**/SKILL.md`  
- **不**做业务查库  

模型：任意语种理解意图 → `load_skill` → 按剧本调业务 tools → 按剧本/system 的回复与多轮策略生成下一句。

### 4.3 Skill 正文应包含的块

```markdown
## Tools
Which tools to call, in what order, required slots.

## Reply strategy
How to present tool results; what not to say; language follow.

## Multi-turn strategy
What to ask when slots missing; how to handle corrections; when to stop and escalate.

## Forbidden
No invented prices/COA; no cross-batch mix; no internal jargon to customer.
```

description：**语种中立**触发语义（in any language），禁止写成「匹配 多少钱|price」词表。

### 4.4 建议 skill 集

| name | 场景 |
|------|------|
| `pricing` | 价格/报价/批量/议价 |
| `product-facts` | 已确认规格字段 |
| `quality-coa` | COA/批号/检测/报告链接 |
| `knowledge-rag` | 政策/介绍/一般资料 |
| `handoff` | 转人工 |
| （可选）`conversation` | 全局多轮与寒暄策略，也可并入 system |

---

## 5. 代码只保留什么

### 5.1 必须保留（结构）

- `noTools: "all"` + 业务 customTools  
- `get_quote` 等工具实现与 DB  
- `wa_id` 闭包、会话按客户隔离  
- 价格数字不对客从非 quote 路径产生  
- **COA 数值的结构化渲染在工具内完成**（`lookup_verified_fact`）：标准 / 实测 / 判定分行输出，
  氨基酸多行报告按规格逐项配对，模型不需要自己对齐「一列范围 + 一列数字」。
  这是取证正确性，不是回复策略——输出语种中立，怎么说仍由模型决定。
- **字段名解析靠库内已有字段**：`Inj. volume` → `injection_volume` 用唯一缩写匹配，
  匹配不上就返回「无已确认字段」，**不**维护「问法 → 字段」的中英词表。

### 5.2 已从主路径移除（策略）

- 正则意图分流后的**固定句回复**  
- 三语 `localizedText` 作为默认客服回复源  
- 「问候直接 return 中英西固定句」作为唯一寒暄实现  
- **兜底话术本身**：原先有 `fallbackScript`(zh) + `fallbackScriptEn` 两份配置，外加一套
  zh/en/es 正则判语种。现在**一句都不留**——「没有可核验资料时怎么说」是 system 里的一条
  策略描述（*说明需要跟同事确认、不要编造*），措辞和语种由模型自己决定。  
  模型整轮没有产出只可能是故障，故障不该由一句写死的客服话术盖过去：**本轮不发 + 转人工**，
  与价格 lint 拦截的处理保持一致。后台不再有兜底话术输入框。

### 5.3 允许的「非策略」注入

向模型提供**事实**，不是写死回复：

```text
✓ Tool 结果：单价 12 USD（模型自己组织语言）
✓ 可选：上次已确认 SKU=XXX（事实缓存）
✗ 「请用下面这句中文回复客户：……」作为唯一输出
```

---

## 6. 与 pi agent 的关系

- 工程使用 `@earendil-works/pi-coding-agent`（内含 agent-core 循环）。  
- **意图、回复、多轮话术**都在 agent 循环里由模型 + 提示词完成。  
- **不**在 agent 外包一层词表路由器当「真大脑」。  
- 会话多轮 = 同一 `AgentSession` 的 message 历史；策略写在 prompt/skills 里读历史、决定下一问。

---

## 7. 目标运行时（主路径）

```
inbound 消息
  →（可选）极薄事实预处理：去重 webhook 等，非意图分类
  → session.prompt(客户原文)   // 不先用正则改写意图
  → 模型：load_skill? → tools? → 自然语言回复（客户语种）
  → 发送 WhatsApp
```

**没有：**

```
if (isPriceQuestion) return bulkPriceGuidance(zh|en|es)
```

作为默认架构。

---

## 8. 分阶段落地

### Phase 0 — 原则（本文）

- [x] 否定词表意图路由  
- [x] 回复策略、多轮策略归提示词/Skills  
- [x] 回退错误实现  

### Phase 1 — Skill + load_skill + 缩短 system

1. [x] 六个 SKILL.md（含 conversation）：Tools / Reply / Multi-turn  
2. [x] `load_skill` tool（`src/brain/skills/loader.ts`）  
3. [x] System：全局回复+多轮策略（语种中立）+ catalog（`prompt.ts`）  
4. [x] 缩短 tool description  
5. [x] 测试：`test/brain/skills.test.ts` 等  

### Phase 2 — 收敛 runtime 硬编码主路径

1. [x] 主路径 `session.prompt(text)`；不再优先 `routePriceInquiry` / 固定三语回复  
2. [x] 保留结构护栏：出站价格 lint、空回复转人工+配置兜底  
3. [x] Admin 可编辑全局策略 markdown（`replyStrategy` / `multiTurnStrategy` 设置项）  
4. [x] 清理 `runtime.ts` 死代码（路由捷径/固定话术）  
5. [x] 2026-07-29：删除只剩测试引用的残留（`withPriceFollowUpContext` 及其正则、
   `resolveCustomerLanguage` 三语判定）  
6. [x] 2026-07-29：删除全部固定兜底话术（`fallbackScript` / `fallbackScriptEn` 设置、
   后台输入框、`DEFAULT_FALLBACK_SCRIPT`），改为 system 里的一条策略描述  

### Phase 3 — Tools 命名收敛

1. [x] `search_faq` → `retrieve_knowledge`  
2. [x] `lookup_product_facts` / `lookup_quality_report` / `lookup_quality_report_link` → `lookup_verified_fact(kind=…)`  
3. [x] Skills 与测试同步新工具名  
4. [x] 保留：`load_skill`、`get_quote`、`search_products`、`get_product_details`、`escalate_to_human`  
5. [x] 2026-07-29：删除 `resolveQuoteText` / `isPriceQuestion` / `resolveQualityReportText`
   三个只被测试引用的旧导出；其中值得留的 COA 结构化渲染搬进 `lookup_verified_fact`，
   问法词表 `QUALITY_QUERY_FIELDS` 换成库内字段名解析

### 明确不做

- 服务端多语言意图词表  
- 主路径写死三语回复模板  
- 主路径正则多轮状态机替代 prompt  
- 客户通道通用 `read`/`bash`  
- 业务数据写进 SKILL.md  

---

## 9. 风险

| 风险 | 缓解 |
|------|------|
| 模型不遵守回复策略 | 策略写进 system+skill；抽检；关键数字仍以 tool 为准 |
| 多轮丢槽位 | skill 写清「结合历史」；可选事实缓存（SKU/qty）非话术 |
| 改 prompt 导致行为漂 | skill/prompt 进 git；关键路径 e2e/抽检 |
| 延迟多一次 load_skill | catalog 足够时模型可直接调 tool；skill 写「可跳过重复 load」 |
| 模型完全不产出 | 本轮不发消息 + 转人工工单（宁可沉默让人接手，也不发一句写死的客服话术） |
| **弱模型不跟随语种** | 见下方「模型档位」——策略靠提示词，前提是模型跟得住提示词 |

### 模型档位（2026-07-29 实测）

给模型看的文本已全部英文化（system、skills、tool 名/参数/返回的内部提示），
剩下的中文只有目录里的真实业务数据、后台界面和工单。即便如此：

| 模型 | 中文对话后收到短英文消息（`price lsit`） |
|------|------------------------------------------|
| `deepseek-v4-flash` | ❌ 继续用中文回；重复采样 + 调 thinking 档位都救不回来 |
| `deepseek-v4-pro` | ✅ 跟随切换 |

结论:**客户通道要用 pro 档**。「回复语种归提示词」这条架构成立的前提是模型有足够的
指令跟随能力;flash 档会被中文对话历史带着走,这不是提示词能补的洞。换模型前先跑一遍
「中文几轮 → 短英文消息」这个场景。

**已知盲区**：`test/e2e/adversarial.test.ts`（报价一致性、不编造价格、议价不改价、语言跟随）
用 `skipIf(!HAS_KEY)`，没有模型 key 的环境会整体跳过——上表第 1、3 行的缓解目前只在有 key 时验证。

---

## 10. 决策摘要

| 决策 | 选择 |
|------|------|
| 意图 / 语种 | 模型 |
| 回复策略 | **提示词 + Skills** |
| 多轮策略 | **提示词 + Skills**（历史在 session） |
| 工具调用纪律 | Skills + system |
| 取证 / 报价 | Tools |
| 词表/正则当路由或话术源 | **不做（主路径）** |

**一句话：**  
意图、回复、多轮都用提示词和 skills 调，不要写死在 runtime；代码只保证 tools 取真、价格不假、会话不串。
