# AI Assistant — WhatsApp 智能电商助手

WhatsApp 电商客服/导购 agent。通道层 vendor 复用 hermes 的 WhatsApp Cloud API 适配器（只取"非个人助手"的通道能力），大脑为自研受限 tool-use 循环。

三条硬约束：

1. **稳定不封号** — 通道即官方 Cloud API 适配器（vendor 自 hermes，MIT）；合规运营（opt-in、24h 窗口、模板消息、质量分监控）
2. **客户会话隔离** — 会话按 `wa_id` 外置存储；大脑无状态（架构保证，无任何全局记忆）；工具层服务端注入身份
3. **能力收敛** — 大脑工具表 = 且仅 = 6 个电商工具，10 轮硬上限；hermes 的 AIAgent/记忆/技能/slash 命令等个人助手机制一概不引入

需求见 [docs/SPEC.md](docs/SPEC.md)；Skill-first 大脑见 [docs/SKILLS-TOOLS-ROUTING.md](docs/SKILLS-TOOLS-ROUTING.md)。  
历史架构/部署/培训文稿见 [docs/archive/](docs/archive/)。
