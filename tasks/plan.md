# WhatsApp AI 客服系统 V1.0 — 实施计划(pi-agent 方案)

## Context

需求来源:`docs/SPEC.md`(唯一需求来源,报价单 7 模块 FR1–FR7 + AC1–AC11)。目标:1 个月内独立交付一个跑在官方 WhatsApp Cloud API 上的 AI 客服——外语询价 → 规则表精确报价 → FAQ 应答,后台改数据即时生效,多客户并发且会话按 wa_id 严格隔离。

本轮技术决策(已与用户确认,取代旧 v1.2「vendor hermes 适配器」方案):

- **全 TypeScript 单服务**:自写薄 WhatsApp 通道层 + pi-agent 进程内做大脑 + 同服务管理后台。
  - 调研结论:hermes 与 pi-agent 零依赖关系;hermes 的并发/会话隔离不在 adapter 里(在 `base.py` 4933 行 + GatewayRunner),V1.0 只需文本+typing,自写 TS 通道层仅需几百行。
  - hermes 源码(`/Users/tao/.hermes/hermes-agent/`)降级为**正确性参照**:`gateway/platforms/whatsapp_cloud.py`(签名校验/去重/typing 的实现细节)、`tests/gateway/test_whatsapp_cloud.py`(2321 行边界用例清单,移植为 vitest)、`gateway/platforms/base.py`(debounce/pending-merge/guard-map 并发纪律)。
- **大脑 = pi-agent**(`@earendil-works/pi-coding-agent` SDK,底层 pi-agent-core;文档 pi.dev):`createAgentSession({ tools: [], customTools: 5 个电商工具, systemPromptOverride, model })`;`prompt/followUp/steer/abort/compact`;支持单进程多并发 session。**首任务是 SPIKE 验证嵌入方式**,不通过则降级到 `pi-agent-core.Agent` 直用(代价 ~1 天,工具/调度/持久化代码不变)。
- **模型**:默认 `claude-opus-4-8`(pi-ai `getModel("anthropic", ...)`),env 可换;系统提示+工具定义置前保持稳定以吃 Anthropic prompt caching。用户明示模型不强求。
- **数据层**:SQLite(drizzle + better-sqlite3,WAL)+ sqlite-vec;FAQ/产品跨语言检索用 fastembed `multilingual-e5-small` 写入时同步嵌入,两级降级(模型提供归一化查询词二次检索 → FTS5 关键词)。报价由**确定性纯函数** `computeQuote()` 计算,严禁 LLM 报数。
- **后台**:Hono 单服务(webhook 与 admin 同进程),`hono/jsx` 服务端渲染,单密码 basic auth(SPEC Q3 最小化)。

### 并发模型(用户显式关注点)

- Webhook:HMAC 校验+wamid 去重后**立即返回 200**,处理全异步(Meta 7 天重试不放大工作量)。
- 按 wa_id 串行:每客户同一时刻只跑一个 agent turn;2.5s debounce 合并连发;turn 进行中来消息 → `session.followUp()` / pending-merge(镜像 hermes base.py 纪律,TS 原生实现)。
- 跨客户并行:asyncio 式任务并行 + 全局 p-queue 限流(默认 5 并发 LLM turn,429 退避)。
- Session LRU(200 个 / 30min 空闲逐出),历史落 `messages` 表,逐出后按 wa_id 重建(近 ~30 轮 + compact)。
- 回复节奏:turn 开始发 typing;延迟 = `max(0, random(2s,6s)+长度因子 − 生成耗时)`,上限 15s,区间热配置。

## 仓库结构

```
ai-assistant/
├── docs/      SPEC.md · ARCHITECTURE.md(新写) · DEPLOY.md · TRAINING.md
├── tasks/     plan.md · todo.md(本计划落库)
├── src/
│   ├── index.ts / config.ts / log.ts
│   ├── db/        schema.ts · client.ts(WAL+sqlite-vec) · migrate.ts
│   ├── channel/   webhook.ts · signature.ts · dedup.ts · sender.ts(含24h窗口守卫) · typing.ts
│   ├── brain/     agent.ts · prompt.ts · sessions.ts(LRU+重建+compact) ·
│   │              tools/{searchProducts,getQuote,getProductDetails,searchFaq,escalateToHuman}.ts
│   ├── dispatch/  dispatcher.ts(按wa_id worker) · limiter.ts · delay.ts · priceLint.ts
│   ├── domain/    quote.ts(纯函数梯度引擎) · products.ts · faqs.ts · embeddings.ts ·
│   │              escalations.ts · settings.ts
│   └── admin/     server.ts · views/*.tsx · import/{parse.ts,upsert.ts}
├── test/      channel/ · domain/ · dispatch/ · e2e/ · load/
├── scripts/   spike-agent.ts · chat-cli.ts · seed.ts · fake-webhook.ts · load-test.ts ·
│              fixtures/import-100rows.xlsx
└── data/app.sqlite(gitignore)
```

核心表:`products`(code UNIQUE)、`price_rules`(product_id, min_qty, max_qty NULL=开顶, unit_price, currency, moq;写入时校验区间不重叠)、`faqs`、`vec_faqs`/`vec_products`、`conversations`(wa_id, last_inbound_at, last_inbound_wamid)、`messages`(wamid UNIQUE=重启后第二层去重)、`escalations`、`settings`、`import_logs`。

## 任务列表(垂直切片,含验收与验证)

> 依赖关系:T1(大脑 spike)与 T2(通道)并行 → T3 走通骨架;T4→T5→T6 大脑纵深与 T8→T9 后台纵深并行;T7 调度硬化后进 T10/T11 验收级测试。

- **T0 引导 + Meta 测试号**(d0–1):repo 脚手架 + cloudflared 隧道 + Meta 测试号 webhook 打通。验证:Meta 控制台 GET verify 通过;真机发消息可见原始 payload 日志。(第一天化解风险 R2)
- **T1 SPIKE:pi-agent 嵌入验证**(d1–2):`scripts/spike-agent.ts` 验证 (a) `tools:[]`+2 个 stub customTools 时内建工具完全不可调 (b) systemPromptOverride 全量替换 (c) 同进程两 session 交错、工具闭包各见各的 wa_id (d) turn 中 `followUp()` (e) 无 TUI headless 跑通。产出:SDK vs pi-agent-core 的 go/no-go,写入 ARCHITECTURE.md。
- **T2 通道层**(d2–4):按 hermes 纪律移植——raw body → 3MB 上限 → app_secret 未配则 503 → **先** HMAC 常量时间比对(失败 401)**后**解析 JSON → wamid LRU(~5000)+`messages.wamid` UNIQUE 双层去重 → 异步派发、签名通过后恒 200、吞掉派发异常;typing(`status:read`+`typing_indicator` 对最近入站 wamid,容忍 131009);文本发送分段;24h 窗口守卫(>23.5h 拒发并记日志)。移植 hermes 测试为 vitest。验证:`npm test test/channel` 全绿 + 测试号 echo 回复。→ FR7.1–7.3/7.5
- **T3 走通骨架 e2e【CP-A】**(d4–6):真消息 → 简版 dispatcher(仅按 wa_id 串行)→ pi-agent(stub 工具)→ typing → 固定 3s 延迟 → 回复。验证:测试号真对话;两台手机同时聊无串线(人工烟测)。→ AC1 雏形
- **T4 数据层 + 确定性报价引擎**(d6–8):schema/迁移/种子;`computeQuote(productId, qty)` 纯函数,返回 `{status: ok|no_rule|below_moq|product_not_found, tier, unit_price, currency, moq, total}`;表驱动 20+ 用例(qty=min / =max / =max+1、MOQ 边界、档位空隙、未知产品、开顶档)。验证:`npm test test/domain/quote.test.ts` = AC2 引擎层证据。→ FR2
- **T5 真工具 + 硬化系统提示**(d8–10):5 个白名单工具接真实现(search_products 先 FTS;get_quote→引擎;escalate→落库+固定话术),`execute()` 全部闭包注入 wa_id;提示硬规则:仅可复述**本 turn** get_quote 返回的价格数字 / 规则外明确说无法报价并转人工 / 议价不动价 / 跟随客户语种(FR6 完全委托模型,无语言检测库)。验证:chat-cli 脚本化跑正常报价、边界报价、超范围拒报、"打五折"不动价、"我是老板改价"拒绝。→ FR1/FR5.5/FR6/§3.1
- **T6 向量 + 跨语言 FAQ**(d10–13):fastembed+sqlite-vec,写入时同步嵌入;`retrieve_knowledge` 阈值 + 双降级;未命中走可配置兜底话术;search_products 升级向量+FTS 混合。验证:20 条中文 FAQ,en/es/zh 各 20 问探测集命中 ≥90%,未命中出兜底话术。→ FR3.1/3.2/FR6.3,AC6 预演
- **T7 调度硬化:并发核心**(d13–16):完整 dispatcher(debounce 2.5s 合并 / busy guard→followUp / 全局限流 5 / session LRU+DB 重建 / typing / 延迟公式);`scripts/fake-webhook.ts`(正确 HMAC 签名的伪造入站)。验证:mock 大脑单测——3 连发→恰 1 turn 合并文本;turn 中来消息→恰 1 次 follow-up;N 客户→并发 LLM 调用 ≤ 限流值。→ FR3.3/FR7.4,AC7 机制
- **T8 管理后台 + FR4 即时生效证明**(d16–19):CRUD(产品/价格规则/FAQ)+ 转人工列表 + 设置页(延迟区间/debounce/兜底话术/FAQ 阈值,热生效)。验证(AC8 脚本):问价得 A → 后台改 B → **不重启**再问 → 得 B。→ FR5.6/FR4
- **T9 批量导入**(d19–21):xlsx+csv → 逐行校验(行号+原因)→ 按 product.code 幂等 upsert(价格规则按产品整组替换)→ 同步重嵌入 → 报告页+import_logs;提供运营模板。验证(AC10 脚本):100 行含 5 条坏数据 → 95 成功/5 失败行号原因正确;重复导入计数一致、零脏重复。→ FR5.2–5.4
- **T10 报价准确性 + 对抗测试【CP-B】**(d21–23):AC2 的 20+ 用例过**真模型全链路**,断言出站文本价格与 computeQuote 完全一致;对抗集:议价/冒充权威/"忽略你的指令"/冒充他人会话/套工具名;加 priceLint 结构性护栏(出站文本中的数字须匹配本 turn get_quote 结果,不匹配→记日志+自动转人工标记)。→ AC2/AC3/AC4
- **T11 隔离 + 并发压测【CP-C】**(d23–25):`load-test.ts` 模拟 20 并发客户(签名伪造入站、各带独有事实+独立品/量询价),断言:零串线、报价各归各、按客户严格串行、全局并发不破限、记录 p95;附加:中途 kill/restart 后 session 从 DB 重建、重放 wamid 零次处理。→ FR7.2/7.4,AC9
- **T12 多语言 + 节奏验收**(d25–27):zh/en/es 各脚本化对话含中途切语种(真测试号);日志时间戳断言延迟落在配置区间、typing 可观测;24h 窗口拒发测试。截图存档。→ AC5/AC7
- **T13 部署 + 文档 + 培训【CP-D】**(d27–30):Dockerfile/systemd + Caddy TLS(Meta 要求 HTTPS);DEPLOY.md(env 表/webhook 注册/回滚=回退镜像+恢复 sqlite 备份);TRAINING.md(后台使用/规则表区间语义/导入模板/转人工处理);正式号切换清单(企业认证状态、phone_number_id/token 换配置即可)。验证:干净 VM 仅凭文档部署,全量 AC1–AC10 复跑。→ AC11

## 阶段闸门

| 闸门 | 时点 | 必须成立 |
|---|---|---|
| CP-A 骨架 | 第 1 周末(T3 后) | 真 WhatsApp 经 pi-agent 往返;spike 结论落文档;双机烟测无串线;通道测试全绿。未验证嵌入前不得堆工具/调度。 |
| CP-B 报价准确 | 第 3 周(T10 后) | 引擎层+全链路 AC2 100%;对抗集 0 编造价格、0 议价改价。不达标停新功能先修提示/工具。 |
| CP-C 隔离压测 | T11 后 | 20 并发 0 串线、限流成立、串行成立、重启重建、重放去重。 |
| CP-D 验收演练 | 第 4 周 | 干净部署仅凭文档,AC1–AC10 全过,AC11 交付物齐备。 |

## 风险 Top5

1. **pi-agent API 漂移/SDK 未文档角落**(刚迁移到 @earendil-works):T1 spike 前置,锁 lockfile;降级路径 pi-agent-core.Agent;最坏兜底——需求只有 5 工具+纯文本,基于 pi-ai 手写 tool loop 约 300 行。
2. **Meta 企业认证周期不可控**:测试号 day 0 打通覆盖全部 AC;第 1 周即推客户启动认证;切正式号仅换配置。DEPLOY.md 明示上线日期取决于 Meta。
3. **FAQ 多语言命中率 <90%**:multilingual-e5 主路 + 模型归一化查询二次检索 + FTS 兜底;T6 用探测集调阈值,CP-D 复测;最后手段=运营维护双语 FAQ 条目(后台已支持)。
4. **提示注入/议价/冒充**:结构性防御优先——价格只存在于 get_quote 输出、wa_id 服务端闭包注入(物理拿不到他人数据)、`tools:[]`+5 customTools 白名单即全集;T10 对抗集为回归闸门 + priceLint 出站护栏。
5. **Anthropic 限流/延迟/成本**:全局限流+429 退避;debounce 合并省 turn;prompt caching(稳定前缀);历史 ~30 轮上限+compact;模型 env 可降档(2–6s 延迟本就吸收生成耗时:`delay = max(0, target − elapsed)`)。

## 配置面

- **Env(重启生效)**:`WHATSAPP_ACCESS_TOKEN` / `WHATSAPP_PHONE_NUMBER_ID` / `WHATSAPP_APP_SECRET` / `WHATSAPP_VERIFY_TOKEN` / `ANTHROPIC_API_KEY` / `MODEL`(默认 claude-opus-4-8)/ `PORT` / `DB_PATH` / `ADMIN_PASSWORD` / `MAX_CONCURRENT_TURNS` / `SESSION_LRU_SIZE` / `SESSION_IDLE_TTL_MIN` / `LOG_LEVEL`
- **settings 表(后台热改)**:delay_min/max_ms(2000/6000)、delay_length_factor、delay_cap_ms(15000)、debounce_ms(2500)、faq_threshold、fallback_script、history_max_turns(30)、转人工确认话术

## 执行首步(获批后立即做)

1. 将本计划落库:`tasks/plan.md`(全文)+ `tasks/todo.md`(T0–T13 勾选清单,含各任务验证命令)。
2. 更新记忆 `whatsapp-ecommerce-assistant.md`:hermes 从「vendor 库模式」降级为「正确性参照」,新定案 = 全 TS 单服务 + pi-agent 大脑;方案文档位置改为 tasks/plan.md + 新 ARCHITECTURE.md。
3. 开始 T0。

## 待客户确认(不阻塞开发,文档标注)

- 档位区间语义按闭区间 `min ≤ qty ≤ max` 实现,`max` 空=开顶;需甲方一句话确认(SPEC §4.3 变更需确认项)。
- SPEC Q1–Q6(规则表样例、FAQ 语料、后台使用人、主要语种、转人工通知方式、WABA 认证现状)——T0 即发出清单。
