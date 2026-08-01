# 剧本动态化，以及要不要拆成两个服务

> 状态：**方案，未落地**。不要把本文读成对现有代码的描述。
> 相关：`docs/SKILLS-TOOLS-ROUTING.md`（剧本路由现状）、`docs/PI-AGENT-CORE-AUDIT.md`（会话内核）

## 一、剧本动态化

### 现状与问题

剧本是随代码发布的文件：

```ts
// src/brain/skills/loader.ts
let cached: CustomerSkillsLoad | undefined;
function loadCustomerSkills() { cached ??= readCustomerSkillsDir(SKILLS_DIR); }
```

三层限制叠在一起：进程内缓存首次读取后不再看磁盘；文件在 `src/brain/skills/*/SKILL.md`，改一句话要重新构建镜像；`SKILLS_DIR` 指向模块自身目录，容器里就是打包进去的那份。

这与 `CLAUDE.md` 的一条不变量冲突：

> **No caching between the admin UI and the brain.** Settings, prices, and catalog are read from the DB on every turn so back-office edits take effect immediately (FR4)。

产品、价格、FAQ、设置全部每轮查库即时生效，**唯独剧本是例外**。当初把剧本当代码资产是合理的（启动自检也按「部署事故」而非「运行时数据」设计）；但要给不同商家配不同话术，这个例外就站不住。

### 方案

**1. 建表，把现有文件灌进去当种子**

```sql
CREATE TABLE skills (
  name        text PRIMARY KEY,
  label       text NOT NULL,
  description text NOT NULL,     -- 进 catalog，决定模型怎么路由
  body        text NOT NULL,     -- load_skill 返回的正文
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  updated_at  bigint NOT NULL
);
```

迁移里把 `conversation / pricing / product-facts / quality-coa / knowledge-rag / handoff` 六个 `SKILL.md` 的 frontmatter 与正文灌入，医药商家迁移后行为不变。

**2. 加载器改查库**

`listCustomerSkills()` 去掉进程缓存，改为查库——与产品/价格同一条 FR4 规则。`formatLoadSkillResult` 每次调用都取最新正文。

**3. `load_skill` 的枚举改动态**

现在参数枚举来自 `CUSTOMER_SKILL_NAMES` 常量。改成按库里 `status='active'` 的剧本生成，走 `lookup_verified_fact` 的 `factKinds` 同一模式：由 `runtime.ts` 在建会话时查一次传进 `createCustomerTools`。

**4. 启动自检改判据**

`assertCustomerSkillsHealthy()` 保留，但从「文件是否存在」变成「必备剧本是否在库且启用」。缺失仍然 fail-fast——剧本没了 bot 照常回话但没了剧本，是最难从日志里看出来的故障。

### 生效粒度（关键，别想当然）

改动传播的时机**不是一个**，取决于改的是哪一部分：

| 改什么 | 何时生效 | 为什么 |
|---|---|---|
| 剧本正文 | **立即** | `load_skill` 每次调用都查库 |
| 剧本目录（名称+描述） | **会话重建后** | 目录拼进 system prompt，而 prompt 在建会话时定型 |
| `load_skill` 参数枚举 | **会话重建后** | 同上，工具在建会话时构造 |

不主动干预的话，正在聊的客户要等 LRU **2 小时空闲逐出**，或消息数越过 `contextMessageLimit` 触发重建。

**让目录也立即生效的机制已经现成**——后台改设置/改产品就是这么做的：

```ts
onSettingsUpdated: () => { refreshRuntimeSettings().then(() => dispatcher.resetSessions()); }
onCatalogChanged: async () => { dispatcher.resetSessions(); ... }
```

保存剧本时触发 `onSkillsChanged` → `resetSessions()` 清空会话 LRU，下一条消息即用新目录重建。**这是本方案里最省事的一步，链路已经通了。**

---

## 二、要不要拆成 agent 服务 + 后台服务

### 结论先说

**有必要隔离，但不必现在拆成两个服务。** 先用 worker 线程解决实测到的问题；真要拆，只拆后台，且 agent 保持单实例。

### 支持拆分的实证

不是理论推演，是代码里能确认的两条：

**1. 后台的重活会阻塞客户回复。** Node 单线程，而这些是 CPU 密集且同步的：

- `src/admin/import.ts:57` — `XLSX.read(buffer, ...)` 同步解析整个工作簿
- `pdf-parse` 抽取 PDF 文本，同样 CPU 密集

大表导入或大 PDF 解析期间，事件循环被占住，**正在等回复的客户一起卡住**。嵌入调用是网络 I/O（异步），不在此列。

**2. 索引调度器跑在同一进程。** `runtime.ts` 起了 `startIndexScheduler(db, ..., 30_000, ...)`，每 30 秒轮询队列做嵌入。它本身不阻塞，但和对话抢同一个进程的资源与错误边界。

### 反对现在拆的理由

**会话状态在进程内。** 活跃 `AgentSession` 存在一个 200 条、2 小时 TTL 的内存 LRU 里。这决定了：

- **拆后台 → agent 仍单实例：没问题**，LRU 照旧
- **把 agent 扩成多实例：代价很大** —— 同一客户必须命中同一实例，否则每条消息都要重建会话（回灌历史 + 重建 pi 会话）。要么做粘性路由，要么把会话状态外置，两条都不便宜

所以「拆服务」和「扩 agent」是两件事，别混为一谈。前者便宜，后者昂贵。

**热更新不构成拆分理由。** 你提到「改了 skills 表热更新 agent 服务」——这是拆分之后**必须解决**的问题，不是拆分的收益。而且它很好解决（见下），不该反过来当作拆分的动机。

### 建议的次序

**第一步：worker 线程隔离解析（推荐先做）**

把 `XLSX.read` 与 `pdf-parse` 放进 `node:worker_threads`。解决了实测到的唯一硬问题，运维形态不变，本地开发、docker-compose、测试全都不用改。约一天工作量。

**第二步：真要拆，只拆后台**

```
agent 服务    webhook + dispatch + brain + 工具        单实例
后台服务      admin API + 导入解析 + 索引调度器         可独立扩缩
共享          同一个 PostgreSQL
```

收益：解析和索引彻底离开对话进程；后台可以只挂内网，agent 单独暴露；两边独立发版。

代价：`resetSessions()` 从进程内函数调用变成跨进程通知，docker-compose 与部署脚本变复杂，本地开发要起两个进程。

**跨进程热更新用 PostgreSQL 的 LISTEN/NOTIFY，不要引入 Redis。**

我们已经有 PG，`pg` 驱动原生支持。后台改完剧本：

```sql
NOTIFY brain_reload, 'skills';
```

agent 侧用一个**专用连接**（不能用 Pool 里的连接，`LISTEN` 是连接级状态）监听，收到就调 `dispatcher.resetSessions()`。语义与现在的进程内回调完全一致，只是跨了进程边界，且不多一个中间件。

### 什么时候值得走第二步

现在不值得——单商家、单实例，worker 线程就够。出现下面任一条再拆：

- 后台使用频繁到即使解析已隔离，仍与对话抢资源
- 需要把后台放进内网、agent 暴露公网的安全边界
- 后台发版频率明显高于 agent（做通用化产品后很可能出现）

---

## 三、落地清单

按依赖排序，每步独立可交付：

1. `skills` 表 + 迁移灌种子 + 加载器改查库（剧本正文即时生效）
2. `load_skill` 枚举动态化 + 启动自检改判据
3. 后台剧本编辑页 + `onSkillsChanged` → `resetSessions()`（目录即时生效）
4. worker 线程隔离 `XLSX.read` / `pdf-parse`
5. （按需）拆后台服务 + LISTEN/NOTIFY 替代进程内回调

前三步是「剧本动态化」，第四步是「别让后台卡住对话」，第五步才是拆分——**前四步做完之后再判断第五步是否还有必要**。

### 验证方式

```bash
npm run typecheck
set -a; . ./.env; set +a; npx vitest run          # 基线 436 通过 / 2 失败
npx vitest run test/brain/skills.test.ts          # 剧本加载与自检主回归面
npx tsx scripts/chat-eval.ts --scenarios=coa      # 改完剧本跑一轮,确认路由没坏
```

第 3 步需要一条新测试：后台改完剧本后，**不重启**、下一轮对话拿到的是新目录——这是「动态生效」唯一可信的证据，人工点一遍不算。
