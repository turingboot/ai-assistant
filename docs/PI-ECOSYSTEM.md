# Pi 生态集成与升级约定

本项目把 Pi 当作 agent runtime，而不是只借用一次模型调用。目标是：Pi 升级时改动集中、客服行为在生产/后台/CLI/评测中一致，并且业务事实不会因为会话缓存而过期。

## 责任边界

Pi 负责：

- `AgentSession` 的 turn loop、重试、消息队列与 provider 调用；
- `SessionManager` 的上下文装载；
- `defineTool` 的参数类型推导与工具定义；
- Inline Extension 的 turn/tool/agent 生命周期事件；
- `estimateTokens` 的上下文容量估算；
- `ModelRuntime` 的模型与凭证解析。

应用负责：

- WhatsApp/Evolution 通道、验签、去重、debounce、并发与可靠发送；
- 商品、价格、FAQ、单据事实和升级工单的业务规则；
- 出站价格硬校验；
- PostgreSQL 中的自然语言历史、工具审计和结构化客户选择状态。

## 唯一客服 turn 路径

生产、后台调试、`chat-cli` 和 `chat-eval` 都必须通过 `src/brain/turnRunner.ts`。空回复恢复、fallback、明确下单、价格校验和工具遥测只在这里实现一次。渠道可以决定是否向运营人员抛出 provider 错误，但不能复制 agent turn 逻辑。

业务工具必须用 `defineTool` 声明。工具函数只执行业务动作并返回内容/`details`；审计、状态持久化和耗时统计由 `src/brain/pi/customerRuntimeExtension.ts` 监听 Pi 事件完成，禁止重新给每个 `execute` 套包装器。

客户 Pi 会话是 hermetic 的：磁盘 Extensions、skills、prompts、themes 和 context files 默认全部关闭，只允许代码显式传入的 Inline Extension。

## 历史与事实新鲜度

`messages.direction = 'tool'` 是审计记录，不会重放给模型。历史价格、库存、商品描述和报告值都可能过期，回答时必须重新调用业务工具。

跨会话只恢复以下稳定选择：

- 已确认的产品 reference/code/name/specification；
- 已确认数量；
- 已确认批次号。

状态保存在 `conversations.agent_state`，带 `schemaVersion`。状态提示明确禁止把这些选择当成当前价格、库存、政策或报告值。状态 schema 不兼容时归零，不做猜测迁移。

`load_skill` 是有意保留的适配：Pi 原生 skill delivery 假定模型能读取文件，而客服会话在 `noTools: "all"` 下没有 `read`。因此 discovery/frontmatter 仍使用 Pi，内容通过白名单 `load_skill` 工具交付。

## 升级步骤

Pi 依赖采用精确版本，并由 Dependabot 放进同一组 PR。升级时：

1. 将 `@earendil-works/pi-ai` 和 `@earendil-works/pi-coding-agent` 更新为同一个精确版本，同时更新 lockfile；
2. 先运行 `npm run test:pi-contract`，确认公共导出、版本配对、`defineTool` 和公开 `AgentSession` API 没有漂移；
3. 运行 `npm run typecheck`；
4. 使用 pgvector PostgreSQL 运行 `npm test`；
5. 至少手工跑一次 `npm run eval:buyers -- --no-judge`，观察真实工具链和回答；
6. 灰度部署后关注 provider error、tool error、价格拦截和 fallback 比例，再全量发布。

如果 Pi 公共 API 发生破坏性变化，只修改 `agent.ts`、`turnRunner.ts`、`customerRuntimeExtension.ts` 三个适配点及其契约测试。不要在渠道、后台或工具实现里加版本分支。回滚时同时回滚两个 Pi 包和 lockfile，数据库中的工具审计/版本化 agent state 无需回滚。
