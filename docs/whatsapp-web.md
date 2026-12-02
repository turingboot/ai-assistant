# 本地 WhatsApp Web 通道

`whatsapp-web.js` 通过 Puppeteer 控制本机 Chromium 中的 WhatsApp Web。它作为独立的 `whatsapp-web` 通道，与 Meta、Evolution 共用现有后台，不另建 agent。

消息路径：WhatsApp Web → 标准化消息 → runtime.receiveMessage → PostgreSQL 去重/落库 → dispatcher → Pi agent → 持久发送任务 → 本地浏览器发送。

## 启动

Windows 用户可直接使用根目录 `start-windows.cmd`，详见 [Windows 部署说明](WINDOWS-DEPLOY.md)。该入口自动查找本机 Chrome，并在 Docker Desktop 中启动数据库。

在项目根目录 `.env` 中配置现有 DATABASE_URL、MODEL 和模型凭证，并增加：

```dotenv
WHATSAPP_WEB_ENABLED=true
WHATSAPP_WEB_ACCOUNT_ID=local
WHATSAPP_WEB_HEADLESS=false
```

现有配置校验仍要求 `WHATSAPP_VERIFY_TOKEN`，只用本地通道时填一个本地握手口令即可，不需要 Meta 的发送凭证。

运行 `npm install`，然后 `npm run dev`。默认打开浏览器，终端会打印登录二维码。在手机 WhatsApp 的「已关联设备」中扫描；等待后台通道状态变为 `connected` 后，用另一个号码发一条文本消息测试自动回复。

可设置 `WHATSAPP_WEB_EXECUTABLE_PATH` 使用已安装的 Chrome；未设置时 macOS 优先使用 `/Applications/Google Chrome.app`，其他环境使用 Puppeteer 自带浏览器。无桌面环境可以设置 `WHATSAPP_WEB_HEADLESS=true`，继续扫描终端二维码。当前接入面向本机运行，现有 Docker 镜像未配置浏览器运行环境。

## 会话与消息

- 登录使用库提供的 LocalAuth，数据在 `data/whatsapp-web/auth/`，网页缓存在 `data/whatsapp-web/cache/`，均由 `.gitignore` 排除。持久登录要求该目录保留。[官方 LocalAuth 文档](https://wwebjs.dev/guide/creating-your-bot/authentication.html)
- 一份账号目录只运行一个服务进程。账号 id 必须是字母、数字、下划线或连字符。
- 只处理收到的一对一文本；自己发送的消息、群聊、广播、状态、图片不进入 agent。
- `@lid` 地址保留为原始地址，不猜测电话号码。会话 key 为 `whatsapp-web:<accountId>:<nativeId>`，不会混入其他通道历史。
- 兼容当前网页不再输出 `MsgKey._serialized` 的格式：消息入库使用稳定字段生成原生 ID，浏览器端通过 `MsgKey.toString()` 恢复库读取会话和发送消息所需的 getter。兼容检查通过后才显示 `connected`；失败原因显示在通道状态中。
- 回复保留现有的退订、人工接管、客服时间窗口和持久任务规则。未连接时回复进入原有重试流程；发送结果不确定时停止立即自动重发，供人工核对。
- 初次加载在 ready 之前的消息不处理。断开后在后台显示状态，需要重新启动服务恢复；身份失效时重新扫码。
- 终端二维码和登录目录包含登录授权信息，不要分享或提交到仓库。

## 验证范围

单元测试覆盖消息过滤、身份隔离、网页生命周期、发送错误和通道分流。真实扫码、收发以及重启恢复登录需要手机账号与可用模型/数据库做端到端验证。
