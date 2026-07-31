# 技术架构 V1.0

> 需求来源 `docs/SPEC.md`;任务与闸门见 `tasks/plan.md` / `tasks/todo.md`。
> 本文只记录**已验证的技术事实与决策**,不记录尚未验证的设想。
>
> 相关: Skill-first（`load_skill` + agent-core 主路径，无词表意图）见 [`docs/SKILLS-TOOLS-ROUTING.md`](./SKILLS-TOOLS-ROUTING.md)。

## 总体形态

单 Node/TypeScript 服务,一个进程同时承担三件事:

```
WhatsApp Cloud API
      ⇅ webhook / Graph
┌─ Node 单服务 ─────────────────────────────┐
│ channel/   薄通道层(签名/去重/typing/发送) │
│ dispatch/  按 wa_id 串行 + 跨客户并发       │
│ brain/     pi-agent 会话 + 5 个电商工具     │
│ admin/     Hono 管理后台(CRUD/导入/设置)  │
│ SQLite(WAL + sqlite-vec)                  │
└───────────────────────────────────────────┘
```

hermes(`~/.hermes/hermes-agent/`)**不再 vendor**,仅作通道层与并发纪律的正确性参照。

---

## T1 决策记录:pi-agent 嵌入方式(2026-07-20 验证)

**结论:采用 `@earendil-works/pi-coding-agent` 的 `createAgentSession()`,每个 wa_id 一个会话。不降级到 pi-agent-core。**

验证方式:`test/brain/agent.test.ts` 6 项自动化断言,零 API key、零花费、可回归(下文"faux 模型"一节)。

### 关键 API 事实(与 pi.dev 在线文档有出入,以本地 `node_modules/@earendil-works/pi-coding-agent/docs/` 为准)

| 事项 | 事实 |
|---|---|
| 版本 | `0.80.10`(三个包同版本) |
| 能力白名单 | `noTools: "all"` 关闭全部内建工具,再用 `tools: [名字...]` 显式放行 + `customTools: [定义...]`。**双保险已验证**:内建 read/bash/edit/write/grep/find/ls 一个都进不来 |
| 系统提示 | 经 `DefaultResourceLoader({ systemPromptOverride })` + `await loader.reload()` **完全替换**,pi 的编码助手人设不残留 |
| 资源发现 | `DefaultResourceLoader` 必须显式传 `cwd` 与 `agentDir`(不传会在内部 `normalizePath` 崩)。技能/AGENTS.md/提示模板全部用 `*Override` 置空,避免部署机文件污染客服人设 |
| 模型注入 | `createAgentSession` 要的是 **`ModelRuntime`**,不是 `Models`。在线文档示例里的 `getModel` **不是 pi-ai 的导出**;真实入口是 `ModelRuntime.create()` 或 `models.getModel(provider, id)` |
| 并发 | 同进程多 `AgentSession` 并发跑互不干扰;工具 `execute()` 闭包捕获的 wa_id 模型无法覆盖 |
| 会话内排队 | `session.followUp()` 在 turn 进行中可排队且不丢消息(T7 调度器据此实现"turn 中来消息") |

### 已验证的结构性保证(对应 SPEC)

1. **§3.1 能力边界**:工具表即全集,不存在"模型自己发现了别的工具"的路径。
2. **§3.1 身份来源**:`wa_id` 由服务端在构造工具时闭包注入,不经过对话内容——客户在对话里自称任何身份都改变不了工具看到的 id。
3. **AC9 会话隔离(结构层)**:两个 session 并发跑,各自历史互不可见,工具各见各的 wa_id。

### faux 模型:让大脑可离线测试

pi-ai 自带 `fauxProvider` / `fauxAssistantMessage` / `fauxToolCall`,可脚本化"模型这一轮说什么、调什么工具",于是 agent 循环能在无 API key、无网络、无花费的前提下确定性回放。封装在 `test/helpers/fauxModel.ts`。

两个踩坑点(已解决,勿回退):
- faux provider 不带 `auth`,而 `Models.stream()` 会走 `provider.auth.apiKey.resolve()` → 需补最小 auth 桩。
- 自建 runtime 的 `getAuth()` 必须返回 `AuthResult` 形状 `{ auth: { apiKey } }`,返回别的形状会报 `Cannot read properties of undefined (reading 'apiKey')`。
- 每个 faux 实例的 provider id 必须唯一,避免并发用例互相覆盖响应队列。

**仍需真模型验证的部分**(不属于 T1):话术质量、多语言跟随、议价抗性——归 T5/T10/T12 验收。

---

## T6 决策记录:FAQ 跨语言检索(2026-07-20)

**结论:不引入向量嵌入。用「模型归一化查询词 + 字符级 TF-IDF 余弦」。**

### 为什么放弃向量嵌入

计划原定 fastembed + `multilingual-e5-small`。实测该包的可用模型只有:
`MLE5Large`(multilingual-e5-**large**,约 2GB)与 `BGESmallZH`(纯中文)。
没有轻量多语言款。为一个月的单机交付拉 2GB 模型 + ONNX 运行时,
部署与冷启动代价与收益不成比例。

### 替代方案

**跨语言这一层交给模型**:它本来就要把中文资料转述成客户语言(FR6.3),
让它顺手在 `retrieve_knowledge` 里多给一个 `query_zh`(中文关键词归纳)。
翻译能力用现成的,检索层只需在中文语料内做模糊匹配。

**检索层算法**:字符单字 + 二元组,按语料 IDF 加权,余弦相似度。三次迭代:

| 迭代 | 裸检索命中率 | 问题 |
|---|---|---|
| 纯二元组 Dice | 55.6% | 功能词主导(「怎么付款」匹到「运费怎么算」);单字内容词切不出来(「不满意能退吗」对「支持退换货吗」相似度为 0) |
| 单字+二元组,IDF 加权余弦 | **88.9%** | 采用 |
| 改用覆盖度评分 | 83.3% | 更差:惩罚查询里本就不该出现在标准问法里的口语词 |

中文不能用 SQLite FTS5:默认分词器切不开中文,「发货时间」会被当成一个
不可分 token,近义改述全部落空。

### 实测数据(20 条中文 FAQ 语料)

| 路径 | 命中率 |
|---|---|
| 裸检索(口语原话直接进检索层) | 88.9% |
| **生产路径**(模型给 `query_zh`)| **100%** ← AC6 验收路径 |
| 跨语言(en/es + `query_zh`) | 100% |
| 仅外语原文、无归一化 | 明显下降(测试中固化此事实,说明 `query_zh` 的必要性) |

测试刻意分成「裸检索基线」与「生产路径」两组:前者防回归并量化归一化这步
值多少,后者才是 AC6。**不把口语原话当作验收路径**——那会绕过生产环境里
模型必做的一步,测出来的数字没有意义。

已知失败模式:纯词汇替换(「邮费」vs「运费」零字符重合)。字符匹配无法跨越,
只能靠模型归一化或真向量。测试里固化了这一点。

**升级路径**:若真实语料上命中率不足,在 `searchFaqsScored` 内叠加
Voyage/OpenAI 嵌入召回,对外接口不变。

---

## 通道层(T2 ✅)

按 hermes `gateway/platforms/whatsapp_cloud.py` 的纪律实现:

1. 读 raw body → 3MB 上限(413)
2. `app_secret` 未配置 → 503(不裸奔)
3. **先** HMAC-SHA256 常量时间比对 `X-Hub-Signature-256`(401)**后**解析 JSON
4. wamid 去重:内存 LRU(~5000)+ `messages.wamid` UNIQUE(重启后仍有效)
5. 签名通过后**恒返回 200**,派发异常吞掉——Meta 7 天重试不放大工作量
6. typing:`{status:"read", message_id:<该会话最近入站 wamid>, typing_indicator:{type:"text"}}`,尽力而为
7. 24h 客服窗口守卫:距最近入站 >23.5h 拒发并记日志

当前进度:全部实现并测试(55 用例)。

## 并发模型(T7 ✅)

- 按 wa_id 串行:同一客户同时只跑一个 turn;2.5s debounce 合并连发;turn 中来消息走 `followUp()`
- 跨客户并行:每客户独立异步任务 + 全局 p-queue 限流(默认 5 并发 LLM turn)
- Session LRU(200 / 30min 空闲)+ 历史落 SQLite,逐出后重建
- 回复延迟 = `max(0, random(2s,6s) + 长度因子 − 生成耗时)`,上限 15s
