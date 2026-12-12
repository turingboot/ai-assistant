# AI Assistant — WhatsApp 智能电商助手

WhatsApp 电商客服/导购 agent。全 TypeScript 单服务:Hono 收 webhook + pi-agent-core 大脑 + PostgreSQL/pgvector。通道层支持官方 Meta Graph API，以及可选的 Evolution API QR 网关；两者共用同一套 Dispatcher、每客户 AgentSession 和业务工具。hermes 只作正确性参照(入站纪律、验签、typing 的做法),**未 vendor 任何代码**。

三条硬约束:

1. **正式通道稳定合规** — 生产默认直连官方 WhatsApp Cloud API，按 opt-in、24h 客服窗口和质量分规范运营；窗口实现为 23.5 小时安全边界，窗口外一律不发。可选 QR 通道必须使用独立号码，并承担非官方 WhatsApp Web 接入风险。
2. **客户会话隔离** — 每个 `wa_id` 一个独立 `AgentSession`,进程内 LRU 持有、PostgreSQL `messages` 表落库;大脑不跨客户共享任何状态;客户身份由工具层闭包注入,模型无从覆盖。
3. **能力收敛** — 大脑工具表 = 且仅 = 7 个电商工具(`noTools:"all"` 先全关,再按白名单放行);本机 `AGENTS.md` 与 `~/.pi` skills 不混入客户会话;剧本由 `load_skill` 按需拉取。

价格有三道独立防线:工具白名单 → 规则引擎(`src/domain/quote.ts`)→ 出站 lint(`src/dispatch/priceLint.ts`)。模型不得复述任何非本轮工具产出的金额,包括自己乘出来的总价。

## 消息可靠性

Meta 验签后仍返回 HTTP 200。服务把入站消息、退订或转人工等状态变更、对应的确认消息放在同一笔 PostgreSQL 事务中。若交接失败，服务将该条和同一客户的后续来信加密暂存到 `data/meta-inbox/`，在启动时和运行期间每 15 秒尝试补录。每个服务实例需要独立、可写、可持久化的目录。Compose 默认挂载了 `./data`。

**轮换 `WHATSAPP_APP_SECRET` 前，先确认暂存目录没有待处理的 `.msg` 文件。** 密钥不匹配时服务会停止启动，防止绕过待处理的退订。请先用原密钥恢复并等候补录完成，再更换密钥。不要将该目录随安装包分发。故障处理和适用边界见[消息接收与恢复说明](docs/MESSAGE-RECOVERY.md)。

## 文档

| 文件 | 用途 |
|---|---|
| [docs/SPEC.md](docs/SPEC.md) | 需求规格,FR / AC 唯一来源 |
| [docs/REVIEW-2026-07-29.md](docs/REVIEW-2026-07-29.md) | 整改决议(逐项 做/目前不做/不做)+ 需甲方确认事项 |
| [docs/SKILLS-TOOLS-ROUTING.md](docs/SKILLS-TOOLS-ROUTING.md) | Skill-first 大脑与工具路由 |
| [docs/PGSQL-MIGRATION.md](docs/PGSQL-MIGRATION.md) | SQLite → PostgreSQL 迁移方案(已落地,存档备查) |
| [docs/EVOLUTION-CHANNEL.md](docs/EVOLUTION-CHANNEL.md) | Meta + Evolution 双通道配置、部署与安全边界 |
| [docs/RAILWAY-DEPLOY.md](docs/RAILWAY-DEPLOY.md) | Railway CLI 发布客服 + Evolution QR 的实操流程与封号风险 |
| [AGENTS.md](AGENTS.md) | 开发规范 + agent 实现原则(优先用 pi-agent-core 已有能力) |
| [CLAUDE.md](CLAUDE.md) | 架构速览与不变量,供 AI 编码助手使用 |

历史架构/部署/培训文稿见 [docs/archive/](docs/archive/)。

本地浏览器扫码接入：见 [WhatsApp Web 通道](docs/whatsapp-web.md)。

Windows 本机部署：安装 Node.js、Docker Desktop 和 Chrome 后，双击根目录 `start-windows.cmd`。首次生成配置，再次启动时自动使用 `db/seed-data.sql` 初始化数据库，并运行后台与本地扫码通道；已有商品时跳过 seed。完整步骤见 [Windows 部署说明](docs/WINDOWS-DEPLOY.md)。

Windows 桌面安装器内置 Node.js 和 PostgreSQL。全新安装从空业务库开始，升级保留已有数据。保存本机配置后，可以直接启动，也可以在停止服务时点击「导入资料包」载入单独提供的 `.aicatalog` 文件。WhatsApp 优先使用系统 Chrome，缺失时按需下载。使用与构建步骤见 [Windows 安装包说明](docs/WINDOWS-INSTALLER.md)。

## AI 导入助手

登录后台后，进入「内容管理 → AI 导入助手」（`/admin/import-assistant`）。描述导入需求，或上传 Excel / CSV / Word（DOC / DOCX）/ PDF / TXT / Markdown；助手会生成商品、FAQ、知识资料的变更预览。可以继续对话修改草稿，核对后点击「确认导入」。每批最多 30 个商品、20 条 FAQ、5 份知识资料；文件最多 10 MB，提取内容最多 6 万字符。Word 在本地提取正文和表格文字，无需安装 Office；加密文档需先解密，图片内容需先转成文字。包装数量和相对价格可以整理成知识草稿；具体改价需要明确 SKU、规格和计价单位，知识规则不会自动同步商品价格。扫描 PDF 沿用现有 OCR 环境，未配置 OCR 时需提供文字版资料。

后台助手共用现有模型配置，通过独立的 pi 会话和工具白名单工作，不把写入工具交给 WhatsApp 客服。商品未提供的字段和价格保留；知识库同标题替换全文并更新检索索引。确认时会检查预览后是否有其他修改，整批写入使用事务，重复确认不会重复导入。会话、附件文本及草稿保存在本机数据库，seed 导出排除这些运营记录。启动时自动执行 `018_admin_import_assistant.sql`（导入会话与草稿）和 `019_word_doc_import.sql`（Word DOC 来源类型）迁移。
