# 剧本热更新机制，以及会话 LRU 能不能进 Redis

> 状态：**方案，未落地**。不要读成对现有代码的描述。
> 相关：`docs/SKILLS-TOOLS-ROUTING.md`、`docs/PI-AGENT-CORE-AUDIT.md`

## 一、会话 LRU 进 Redis：不可行，且不必要

### 为什么不可行

LRU 里存的不是数据，是活对象：

```ts
export interface DispatcherBrain {
  prompt(text: string): Promise<string>;   // 闭包持有 pi AgentSession
  followUp(text: string): Promise<void>;
  dispose(): void;                          // 持有模型连接句柄
}
```

`CustomerState` 里还有 `timer: NodeJS.Timeout`。这些都不可序列化——不是设计取舍，是类型上不可能。

### 为什么不必要

它缓存的东西**本来就已经持久化了**。会话是从 PostgreSQL 重建的：`getCompletedConversationHistory` 取历史，`initialHistory` 回灌进新建的 pi 会话。LRU 纯粹是热缓存，作用是省掉每轮重放历史的开销；丢了只是慢，不丢数据。

所以多实例要解决的从来不是「会话去哪」，而是下面三件——**它们才是真的会出错的地方**。

### 多实例真正会坏的三处

现在这三处都是进程内状态，多实例下直接失效：

| 位置 | 现状 | 多实例下的后果 |
|---|---|---|
| `CustomerState.running` | 进程内布尔 | 两个实例同时为一个客户跑 turn → **回复交错** |
| `CustomerState.buffer` + `timer` | 进程内 debounce | 同一批消息被两个实例各自合并 → **客户收到两条回复** |
| `PQueue(maxConcurrentTurns)` | 进程内限流 | 实际并发变成 N × 5 → **模型配额被打爆** |

第一条是正确性问题，不是性能问题。

### 两个可行方向

**方向 A：入口按 `waId` 哈希做粘性路由（推荐）**

同一客户永远落到同一实例，上面三处进程内状态**全部继续有效，dispatcher 一行不用改**。Redis 只在你确实需要全局限流时才用得上。

代价：实例增减时哈希环变动，部分客户的会话会重建一次——而重建本来就是支持的路径（消息数超限时就会重建），不是新风险。

**方向 B：状态外置到 Redis**

`running` 改成带 TTL 的分布式锁，`buffer` 改成 Redis list，限流改成分布式信号量。AgentSession 仍留在进程内，客户漂到新实例时按现有逻辑从 PG 重建。

代价：dispatcher 那 319 行里最讲究的部分（去抖合并、turn 进行中转 `followUp`）要重写成分布式版本，而这部分现在有完整测试覆盖、且是「零串线」压测的主体。

**建议 A。** B 的收益只有「不依赖 LB 配置」，代价是重写系统里并发语义最微妙的一块。

---

## 二、剧本热更新机制

### 目标

后台改完剧本，**不重启**、不等 LRU 过期，下一条消息就用新的。同时满足：不给每轮对话增加可观延迟；单实例现在能用，将来多实例也能用。

### 存储

```sql
CREATE TABLE skills (
  name        text PRIMARY KEY,
  label       text NOT NULL,
  description text NOT NULL,     -- 进 catalog，决定模型怎么路由
  body        text NOT NULL,     -- load_skill 返回的正文
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  updated_at  bigint NOT NULL
);

-- 全局版本号:任何一次剧本写入都自增。兜底通路靠它判断"要不要重读"
CREATE TABLE skills_version (
  id      smallint PRIMARY KEY CHECK (id = 1),
  version bigint NOT NULL DEFAULT 1
);
```

迁移里把现有六个 `SKILL.md` 的 frontmatter 与正文灌入，医药商家迁移后行为不变。

### 加载：带版本的进程内缓存

```ts
let cached: { version: bigint; skills: CustomerSkillMeta[] } | undefined;

async function loadCustomerSkills(db: SqlClient): Promise<CustomerSkillMeta[]> {
  const version = await currentSkillsVersion(db);   // SELECT version FROM skills_version
  if (cached?.version === version) return cached.skills;
  cached = { version, skills: await readSkillsFromDb(db) };
  return cached.skills;
}
```

版本查询是主键单行读，比每次全表读剧本正文便宜得多。**这一层保证了正确性**：无论通知有没有到，最多落后一次查询。

### 失效：NOTIFY 走快路，版本查询兜底

用 PostgreSQL 的 `LISTEN/NOTIFY`，不引入 Redis——我们已经有 PG，`pg` 驱动原生支持，而且**所有监听者都会收到**，天然支持多实例。

后台保存剧本时，在同一个事务里：

```sql
UPDATE skills SET ... WHERE name = $1;
UPDATE skills_version SET version = version + 1 WHERE id = 1;
NOTIFY skills_changed;
```

agent 侧用一条**专用连接**监听（`LISTEN` 是连接级状态，不能从 Pool 里借，用完还回去就没了）：

```ts
const listener = new Client({ connectionString });
await listener.connect();
await listener.query("LISTEN skills_changed");
listener.on("notification", () => {
  clearCustomerSkillsCache();      // 已有,原来是测试辅助,升为生产 API
  dispatcher.resetSessions();      // 已有,后台改设置/改产品就是走这条
});
```

**两条通路各司其职**：NOTIFY 让改动毫秒级到达；版本号保证连接断了也不会一直用旧数据（重连后下一次加载自然发现版本变了）。缺任何一条都不完整——只有 NOTIFY 会在断连时静默失效，只有版本号则要么延迟要么频繁查询。

### 传播：为什么还要 `resetSessions()`

这是最容易想当然的一处。改动生效的时机**不是一个**：

| 改什么 | 何时生效 | 为什么 |
|---|---|---|
| 剧本正文 | **立即** | `load_skill` 每次调用都走加载器 |
| 剧本目录（名称+描述） | **会话重建后** | 目录拼进 system prompt，而 prompt 在建会话时定型 |
| `load_skill` 参数枚举 | **会话重建后** | 工具同样在建会话时构造 |

不清空会话的话，正在聊的客户要等 LRU **2 小时空闲逐出**、或消息数越过 `contextMessageLimit` 才会看到新目录。

`dispatcher.resetSessions()` 清空 LRU，下一条消息即用新目录重建会话。**这条链路已经通了**——后台改设置、改产品目录就是这么做的：

```ts
onSettingsUpdated: () => { refreshRuntimeSettings().then(() => dispatcher.resetSessions()); }
onCatalogChanged: async () => { dispatcher.resetSessions(); ... }
```

剧本只是接上同一条路。

### 配套改动

- `load_skill` 的参数枚举从 `CUSTOMER_SKILL_NAMES` 常量改为按库里 `status='active'` 生成，走 `lookup_verified_fact` 的 `factKinds` 同一模式（建会话时查一次传进 `createCustomerTools`）
- `assertCustomerSkillsHealthy()` 保留 fail-fast，判据从「文件是否存在」改为「必备剧本是否在库且启用」——剧本没了 bot 照常回话但没了剧本，是最难从日志看出来的故障
- 后台剧本编辑页，带 `formatSkillCatalog()` 的实时预览

---

## 三、落地次序

1. `skills` + `skills_version` 表，迁移灌种子
2. 加载器改查库 + 版本缓存（**剧本正文即时生效**）
3. `load_skill` 枚举动态化 + 启动自检改判据
4. LISTEN/NOTIFY 监听器 + `onSkillsChanged` → `resetSessions()`（**目录即时生效**）
5. 后台编辑页

1–3 步做完，正文已经能动态改；第 4 步才让目录也即时。

### 验证方式

```bash
npm run typecheck
set -a; . ./.env; set +a; npx vitest run          # 基线 436 通过 / 2 失败
npx vitest run test/brain/skills.test.ts          # 剧本加载与自检主回归面
npx tsx scripts/chat-eval.ts --scenarios=coa      # 改完剧本跑一轮,确认路由没坏
```

**第 4 步必须有一条新测试**：改完剧本、**不重启**，下一轮对话拿到的是新目录。这是「热更新」唯一可信的证据，人工点一遍不算。测试里可以直接对 dispatcher 断言，不必真起两个进程。
