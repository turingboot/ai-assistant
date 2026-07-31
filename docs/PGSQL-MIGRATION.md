# SQLite → PostgreSQL 迁移方案

> **状态:已落地。本文是迁移前写的方案,存档备查,不再描述当前代码。**
> 当前实现见 `src/db/postgres.ts`、`db/migrations/`、`src/domain/postgres/`;
> 架构现状与遗留代码的边界见根目录 `CLAUDE.md`。
> 已知残留:测试仍大量以同步方式调用已改 async 的仓储;
> `src/domain/postgres/priceReview.ts` 仍在调用迁移前的同步函数。
>
> 决策日期:2026-07-29
> **驱动**:数据存储更稳定 · **现有数据**:要迁 · **双后端**:不保留,一次性切掉
> 估算:**7–12 天**(对比:[整改清单](./REVIEW-2026-07-29.md) 全部 6 项合计 3–3.5 天)

---

## 0. 先明确「稳定」买到的是什么

SQLite 在 WAL + fsync 下崩溃安全性本身不弱。这套系统真正的稳定性缺口是三条,换 PG **只有配套做到位才能真正解决**:

| 缺口 | 现状 | PG 后要配套做到 |
|---|---|---|
| 无副本、无时间点恢复 | 单文件在一台机器上,磁盘坏 = 数据没了 | 流复制或托管实例(RDS 类)+ PITR |
| 备份不安全 | 直接拷贝运行中的 `.db` 文件可能拷到撕裂状态 | `pg_dump` / 托管快照 |
| 迁移过程本身有风险 | `src/db/client.ts` 的 `migrateSchema()` 用 `PRAGMA foreign_keys = OFF` + 建新表搬数据,中途崩溃会留下半成品 | 编号迁移文件 + 迁移表,**PG 的 DDL 在事务内,失败整体回滚** |

第三条是这次改造顺带拿到的实打实的收益;前两条**必须在部署侧落实**,只换引擎不配副本等于没买到。

---

## 1. 改造面(实测)

| 项 | 数量 | 说明 |
|---|---|---|
| `.prepare()` 调用点 | **167** | 分布在 16 个文件,`knowledge.ts` 35、`priceVersions.ts` 24、`products.ts` 20 最重 |
| 同步 domain 函数 | **78**(异步仅 6) | **本次改造的主要成本** |
| `db.transaction()` | 11 | better-sqlite3 的同步事务 API,PG 无对应物 |
| 建库的测试文件 | 17 | 测试基座要整体换 |
| `drizzle-orm` 实际使用 | **0** | 在 `package.json` 里,`src/` 零引用 |

**没有 ORM 挡在中间**,167 处全是裸 SQL,方言直接焊死:19 处 `AUTOINCREMENT`、7 处 `INSERT OR IGNORE/REPLACE`、3 处 `PRAGMA`、查 `sqlite_master`、以及 `max_qty IS r.max_qty` 这种 SQLite 专有的 NULL 安全比较。

**最大的风险不是 SQL,是同步变异步。** better-sqlite3 同步返回,`pg` 是异步:78 个同步函数全部要变 `async`,并一路传染到 `runtime.ts`、`brain/tools/`、`admin/`。漏一个 `await` 大多数情况 TypeScript 会报错,但不是全部——`if (promise)` 恒真、`promise` 进日志变 `[object Promise]` 都编译得过,表现为偶发竞态。

**缓解措施(必做)**:改造前先开 `@typescript-eslint/no-floating-promises` 和 `no-misused-promises`,让漏掉的 `await` 在 lint 阶段暴露,而不是等运行时。

---

## 2. 待定的技术选型

以下两项**尚未决定**,建议开工前定掉:

### 2.1 查询层:裸 SQL 还是上 drizzle

`drizzle-orm` 已经在依赖里但一次没用过,所以是"现在采用"还是"删掉这个死依赖"的问题。

- **建议:保持裸 SQL,用 `pg`(node-postgres)+ 参数化查询,同时删掉 drizzle 这个死依赖。**
  理由:167 处机械翻译已经够大,再叠一层 ORM 的 schema DSL 是把两种风险乘起来。drizzle 以后可以逐模块增量采用,不必和迁移绑在一起。
- 反方意见:如果长期一定要上 ORM,现在一次做完比来回改两遍省。这条成立与否取决于是否真有第二个人要长期维护 SQL。

### 2.2 迁移工具

- **建议:编号 SQL 文件 + `schema_migrations` 表,每个迁移在一个事务里执行。** 不引新框架,而 PG 的事务性 DDL 让"失败即整体回滚"天然成立,正好补掉 §0 的第三条缺口。
- 备选:`node-pg-migrate` / `drizzle-kit`,功能更全,但引入新工具链。

---

## 3. 方言映射清单

| SQLite | PostgreSQL |
|---|---|
| `INTEGER PRIMARY KEY AUTOINCREMENT` | `BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY` |
| `INSERT OR IGNORE` | `INSERT ... ON CONFLICT DO NOTHING` |
| `INSERT OR REPLACE` | `INSERT ... ON CONFLICT (...) DO UPDATE SET ...` |
| `a IS b`(NULL 安全比较) | `a IS NOT DISTINCT FROM b` |
| `PRAGMA table_info(t)` | `information_schema.columns` |
| `PRAGMA foreign_keys` | 不需要,PG 始终强制 |
| `sqlite_master` | `information_schema` / `pg_catalog` |
| `REAL` | `DOUBLE PRECISION` |
| `BLOB`(embedding) | `vector(N)`,见 §4 |

**时间戳保持 `BIGINT` 存毫秒**,不要顺手改成 `timestamptz`——那会牵动所有读写时间的代码,属于范围外的改动,应单独决策。

---

## 4. 向量检索:这块反而最干净

`src/domain/semanticIndex.ts:38` 已经有 `SemanticIndex` 接口,注释明确写着 retrieval 代码不依赖 `vec0` SQL。所以:

- 新增 `PgVectorSemanticIndex implements SemanticIndex`,**检索侧调用方一行不动**。
- 现有 embedding 是 Float32 blob,维度一致,可直接转成 pgvector 的 `vector` 类型,**不需要重新调用 embedding 接口**(省钱省时间)。
- 索引用 HNSW(召回质量优先)。
- **顺带能删掉一个 workaround**:`semanticIndex.ts:84` 现在要 over-fetch,因为 `vec0` 必须先做 KNN 再做关系过滤;pgvector 没有这个限制,过滤和排序可以写在同一条查询里。

---

## 5. 事务

better-sqlite3 的 `db.transaction(fn)` 是同步的,11 处。PG 要显式从连接池借出 client、`BEGIN` / `COMMIT` / `ROLLBACK`。

需要一个 `withTransaction(pool, async (client) => ...)` 助手,并且**事务内的所有查询必须走同一个 `client`,不能走 pool**——走了 pool 就是另一条连接,事务语义直接失效,而且不会报错。这是这块最典型的 bug,评审时逐处检查。

---

## 6. 测试基座

17 个测试文件现在直接建 SQLite 库。切换后:

- **建议:`docker-compose` 起一个 PG,每个测试文件用独立 schema(`CREATE SCHEMA test_xxx`)做隔离**,比每个测试起一个容器快得多。
- 代价:本地跑测试从此需要 Docker。
- **与整改项 2.4(基础 CI)的衔接**:GitHub Actions 用 `services:` 挂一个 postgres 容器即可,不需要任何 API key,和 2.4「无 key CI」的决定不冲突。

---

## 7. 数据搬迁

现有数据要迁(产品目录、价格规则、知识库、历史对话)。

1. 一次性脚本:读 SQLite → 写 PG,按表逐个搬,外键顺序从被引用表开始。
2. embedding 直接搬,不重算(维度一致)。
3. **校对**:逐表比对行数;对 `products` / `price_rules` / `price_rule_versions` 抽样比对字段;在两边各跑一遍同样的 `get_quote` 与语义检索,结果必须一致。
4. 切换当天停写(后台只读),搬完校对通过再放开。

---

## 8. 分期

| 阶段 | 内容 | 产出判据 |
|---|---|---|
| P0 | 定 §2 两项选型;开 `no-floating-promises` lint | 选型写进本文 |
| P1 | schema 移植 + 迁移工具落地 | PG 上能从零建出完整 schema |
| P2 | db 层 + `withTransaction` 助手 + **拿 `conversations.ts` 做垂直切片**(只有 6 处 prepare) | 一条链路端到端跑通,借此校准 async 传染的真实成本 |
| P3 | 其余 domain 按文件迁,`knowledge.ts`(35)、`priceVersions.ts`(24)放最后 | 全量测试通过 |
| P4 | `PgVectorSemanticIndex` | 语义检索结果与 SQLite 版一致 |
| P5 | 测试基座 + CI service 容器 | CI 绿 |
| P6 | 数据搬迁 + 校对 + 切换 | §7 校对全过 |

P2 是关键节点:垂直切片跑完就能把 7–12 天的估算收窄,**如果 async 传染的成本明显超预期,这是唯一一个还能低成本调整方案的位置。**

---

## 9. 与整改清单的先后

**建议先做完 [整改清单](./REVIEW-2026-07-29.md) 的 6 项(3–3.5 天),再启动 PG 迁移。**

理由:1.1 / 1.2 是客户直接可感知的问题,PG 迁移在 7–12 天里对客户零可见改善;先做 PG 意味着这两条要压后两周以上。

**已知代价(不掩盖)**:1.1 会新增 `conversations` 的查询、1.3 会往 sqlite-vec 里加产品向量索引,这些新代码之后要跟着迁一遍。但两处都在 P3/P4 的机械翻译范围内,增量很小——比压后客户可感知的修复划算。
