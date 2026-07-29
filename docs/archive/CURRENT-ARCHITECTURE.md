# 当前系统架构概览

> 更新时间：2026-07-21（归档）。当时代码快照；决策底稿见同目录 `ARCHITECTURE.md`。  
> 现行文档：`docs/SPEC.md`、`docs/SKILLS-TOOLS-ROUTING.md`。

## 1. 总体形态

系统是一个单进程 Node.js 22 / TypeScript 服务，使用 Hono 提供 WhatsApp Webhook、健康检查和管理后台。客服 Agent、消息调度、业务规则和 SQLite 数据访问都运行在同一进程内；Caddy 作为独立容器负责 HTTPS 和反向代理。

```mermaid
flowchart LR
    WA["WhatsApp Cloud API"] -->|HTTPS Webhook| Caddy
    Caddy --> App["Hono 应用"]
    App --> Channel["通道层：验签、解析、去重"]
    Channel --> DB[("SQLite / WAL")]
    Channel --> Dispatcher["调度器"]
    Dispatcher --> Brain["每个 wa_id 独立 AgentSession"]
    Brain --> Tools["5 个业务工具"]
    Tools --> Domain["产品、报价、FAQ、转人工"]
    Domain --> DB
    Brain --> PriceLint["出站价格校验"]
    PriceLint --> Sender["延迟、分段、24h 窗口检查"]
    Sender -->|Graph API v21.0| WA
    Admin["管理后台 /admin"] --> App
    Admin --> DB
    Brain <--> Model["Anthropic / DeepSeek / OpenAI 等模型"]
```

## 2. 消息处理链路

1. Meta 请求经 Caddy 到达 `GET/POST /webhook`。
2. POST 请求依次执行 3 MB 限制、App Secret 检查、HMAC-SHA256 验签、JSON 解析和 `wamid` 去重。验签成功后即使下游失败也返回 200，避免 Meta 重试放大。
3. 入站消息先写入 SQLite，再按 `wa_id` 进入调度器。
4. 调度器合并 2.5 秒内的连发消息，同一客户严格串行，不同客户并行。
5. Agent 通过白名单工具检索产品、确定性报价、查看详情、搜索 FAQ 或创建转人工工单。
6. 回复经过价格数字校验、拟人延迟和 WhatsApp 24 小时客服窗口检查后发送，并记录出站消息。

## 3. 核心模块

| 模块 | 职责 |
|---|---|
| `src/channel/` | Webhook 验签、消息解析、内存去重、Graph API 发送和 typing |
| `src/dispatch/` | 消息合并、客户级串行、全局限流、回复延迟、价格护栏 |
| `src/brain/` | 受限 AgentSession、系统提示和业务工具白名单 |
| `src/domain/` | 产品、阶梯报价、FAQ 检索、会话、设置和转人工规则 |
| `src/db/` | SQLite 建表、WAL 模式和外键配置 |
| `src/admin/` | 产品/价格/FAQ CRUD、Excel 导入、转人工、设置和调试对话 |
| `src/runtime.ts` | 连接通道、数据库、调度器、Agent、后台和发送器 |

## 4. Agent 与业务安全

- 每个 `wa_id` 使用独立 Agent 会话，身份由服务端闭包注入，客户无法通过提示词修改身份。
- `noTools: "all"` 关闭文件、Shell、编辑等内建工具，只开放 5 个电商工具。
- 报价只能由整数“分”计算的阶梯价格规则产生，模型只负责转述。
- 出站价格护栏会拦截本轮报价工具未返回的金额，并自动创建转人工记录。
- FAQ 使用模型提供的中文归一化关键词，加字符级 TF-IDF 检索；当前不依赖向量数据库。

## 5. 并发与状态

- 默认最多同时执行 5 个完整对话轮次，超出的请求进入 `p-queue` 等待。
- Session LRU 默认保留 200 个会话，空闲 30 分钟后逐出；历史消息保存在 SQLite，可重新构建会话。
- 已有 20 个客户同时涌入的隔离和限流测试，但测试使用假模型与假 Graph API。生产吞吐仍受模型 RPM/TPM、响应时延和服务器资源影响。
- 当前是单实例架构。若需要水平扩容，应把队列、去重和会话状态迁移到共享基础设施，并将 SQLite 升级为可多实例访问的数据库。

## 6. 数据与部署

SQLite 保存 `products`、`price_rules`、`faqs`、`conversations`、`messages`、`escalations`、`settings` 和 `import_logs`。WAL 模式降低后台写入对客服读取的阻塞，`messages.wamid` 唯一约束提供重启后的第二层去重。

生产部署由 Docker Compose 管理：`assistant` 容器运行应用并挂载 `./data`，`caddy` 容器提供 80/443 端口和有效 HTTPS 证书。`/health` 用于容器健康检查。

## 7. 当前边界

- 并发上限目前在 `src/runtime.ts` 中默认为 5，尚未真正接入文档所提到的 `MAX_CONCURRENT_TURNS` 环境变量。
- V1.0 不支持 24 小时窗口外的 WhatsApp 模板消息、订单、收款或物流跟踪。
- 管理后台只有 Basic Auth 单账号，不含多角色权限、审批流和运营报表。
- 单机 SQLite 适合当前小到中等流量；扩大承诺前应使用真实模型和真实网络进行容量压测。

## 8. 知识库与结构化主数据分层（建议演进方向）

当前实现还不是完整的 RAG 知识库：产品通过 SQL `LIKE` 查询，FAQ 通过字符级 TF-IDF 查询，缺少文档分块、来源、版本、语义向量和召回置信度。产品描述较短时可以工作，但面对同义词、多语言、长说明书和多份业务资料会逐渐失效。

推荐采用“双通道”，不要把所有信息都向量化：

| 数据类型 | 责任边界 | 查询方式 |
|---|---|---|
| 产品编码、名称、规格字段、价格档位、MOQ | 结构化主数据，必须精确、可审计 | SQL 精确查询；`get_quote` 只走价格规则 |
| 产品卖点、材质、用途、包装、认证、交期说明 | 产品知识库，允许自然语言表达 | 产品 ID 过滤后的混合检索 |
| 退换货、付款、物流、定制等业务政策 | FAQ/政策知识库 | 关键词 + 向量召回，按置信度决定是否回答 |

目标链路如下：

1. `search_products` 从产品知识库做混合召回，返回候选产品编码。
2. `get_product_details` 合并结构化字段和该产品的知识片段。
3. `retrieve_knowledge` 从带有来源、语言、版本和生效状态的知识片段中召回答案。
4. `get_quote` 仍然只读取结构化价格规则；知识库永远不能产生或修改价格。
5. 低置信度、资料冲突或过期内容:工具只返回「无可核验资料」这一事实并转人工,具体怎么跟客户说由模型按全局回复策略决定(不存在固定兜底话术)。

建议新增 `knowledge_documents` / `knowledge_chunks` 概念，至少保留 `source`、`product_id`、`language`、`version`、`updated_at` 和索引状态。单机阶段可以先保留 SQLite 作为事实库，并用 FTS/现有 TF-IDF 做词法召回；随后通过 `KnowledgeRetriever` 接口接入向量索引和混合重排，不让 Agent 工具绑定具体检索供应商。导入、更新和删除必须同步处理文档版本与索引，检索测试应覆盖同义词、跨语言、产品过滤、低置信度和价格不可越权。
