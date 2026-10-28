# Windows 本机部署：双击启动 WhatsApp 客服

需要不手动安装依赖的版本，可使用 [Windows 私有安装包方案](WINDOWS-INSTALLER.md)，安装后在界面填写模型配置。本页保留源码 + Docker 启动器的部署方式。

适用场景：Windows 桌面电脑运行后台，通过本机 Chrome 扫码接入 `whatsapp-web.js`，模型使用现有 API 服务。

```text
手机 WhatsApp 扫码
        ↓
Windows Chrome ← whatsapp-web.js ← Node.js 后台 → 模型 API
                                      ↓
                       Docker Desktop 内的 PostgreSQL / pgvector
```

## 1. 一次性准备

建议使用 Windows 11 x64，按以下顺序安装：

1. [Node.js 官方安装包](https://nodejs.org/en/download)：项目最低要求 **22.19.0**，可使用符合要求的 LTS 版本。
2. [Docker Desktop for Windows](https://docs.docker.com/desktop/setup/install/windows-install/)：按安装向导启用 WSL 2，完成要求的重启。打开 Docker Desktop，等待引擎启动，使用 **Linux containers**。Windows 版本、WSL 和硬件要求以该官方页面为准。
3. [Google Chrome](https://www.google.com/chrome/)：安装在通常位置即可，启动器会自动查找。

将项目完整源码放在例如 `C:\ai-assistant`。使用 Git 获取，或复制源码；不要复制 Mac/Linux 的 `node_modules`、`.venv` 和浏览器登录目录。源码需要包含隐藏文件 `.env.example`，以及 `src`、`scripts`、`db`、`package-lock.json`。**把你现有的 seed 保留在 `db/seed-data.sql`，首次部署自动导入。**

## 2. 首次双击：生成配置

双击项目根目录的 **`start-windows.cmd`**。

如果没有 `.env`，启动器会从 `.env.example` 创建它，自动生成独立的数据库密码、后台账号、后台密码和本地握手口令，启用 WhatsApp Web 通道，并用记事本打开配置。**已有 `.env` 不会被覆盖。**

填写模型配置。可以使用已经验证可用的配置，API Key 需要在这台 Windows 电脑上单独填写。

如果用 OpenAI 兼容网关，配置形如：

```dotenv
MODEL=openai-compat/你的模型ID
FALLBACK_MODEL=
OPENAI_COMPAT_BASE_URL=https://你的网关地址/v1
OPENAI_COMPAT_API_KEY=你的API密钥
```

将 `.env` 中对应的注释行取消注释，避免同时保留多个同名有效配置；上下文和最大输出参数按实际模型填写。也支持 `.env.example` 中的 pi 内置 provider 配置方式。此启动器使用现有 pi 模型调用流程。

后台登录账号和密码在同一个 `.env` 中：`ADMIN_USERNAME`、`ADMIN_PASSWORD`。用户名至少 10 个字符，密码至少 20 个字符。自动生成的值满足要求。

保存并关闭记事本。第一次只生成配置，需要再次双击启动。

### 如果复用其他电脑的 `.env`

确认下面配置适用于 Windows 本地环境：

```dotenv
WHATSAPP_WEB_ENABLED=true
WHATSAPP_WEB_ACCOUNT_ID=local
WHATSAPP_WEB_HEADLESS=false
EVOLUTION_ENABLED=false
PORT=3000
DATABASE_URL=postgresql://ai_assistant:与POSTGRES_PASSWORD一致的密码@127.0.0.1:25432/ai_assistant
```

密码中的特殊字符要做 URL 编码，例如 `@` 写成 `%40`。启动器生成的随机密码不需要编码。`POSTGRES_PASSWORD` 与数据库 URL 中的密码必须一致；已有数据库卷的密码不能只通过改 `.env` 来变更。

删除原来的 Mac 浏览器路径设置，让启动器自动查找 Windows Chrome。非标准安装位置可以指定：

```dotenv
WHATSAPP_WEB_EXECUTABLE_PATH=C:/Program Files/Google/Chrome/Application/chrome.exe
```

本入口管理项目 Compose 中的本地数据库，因此会拒绝远程或容器内部主机名的 `DATABASE_URL`。使用自管数据库时，可自行安装依赖、构建后台，然后运行 `npm start`。

## 3. 再次双击：启动服务

保持 Docker Desktop 已启动，再双击 **`start-windows.cmd`**。它会：

1. 检查配置、Chrome、端口占用和重复启动。
2. 首次或依赖锁文件/Node 版本变化时执行 `npm ci`；使用已安装的 Chrome，跳过 Puppeteer 浏览器下载。
3. 构建后台页面。
4. 只启动并等待 PostgreSQL 容器就绪，保留已有数据卷。
5. 运行现有 `scripts/load-seed.ts`：先执行数据库迁移，再导入你的 `db/seed-data.sql`。检测到已有商品时跳过导入；启动器为此步骤固定设置 `FORCE_SEED=0`。
6. 导入成功后在 Windows 本机启动应用和 Chrome；导入失败会停止启动并显示错误。

第一次下载依赖和数据库镜像可能需要较长时间。看到服务监听日志后打开：

- 后台：[http://localhost:3000/admin](http://localhost:3000/admin)
- 健康检查：[http://localhost:3000/health](http://localhost:3000/health)

手机 WhatsApp →「已关联设备」→「关联设备」，扫描启动器终端或 Chrome 中的二维码。后台「系统设置 → 消息通道」显示已连接后，用另一个号码发消息验证。

**运行期间保持启动窗口和受控 Chrome 打开，电脑保持开机且不休眠。** 本方案是在用户登录后的桌面会话运行。它不会安装 Windows 系统服务，也不会设置开机自启。

## 4. 停止、重启与数据

- 停止客服：在启动窗口按 **Ctrl+C**，等待进程退出；如果命令窗口询问是否终止批处理，确认即可。
- 再次运行：打开 Docker Desktop，双击 `start-windows.cmd`。通常可以复用本机登录会话；失效时重新扫码。
- 完全停止本项目数据库：客服停止后，在项目目录终端运行 `docker compose --env-file .env -f docker-compose.yml stop postgres`，数据卷保留。
- 更新代码后：停止客服、更新源码、重新双击。启动器会重建后台；依赖变化时自动重装。

数据库保存在 Docker 的 `postgres_data` 卷；浏览器会话在 `data/whatsapp-web/auth/`。不要删除数据卷或在运行时复制登录目录。运行锁在 `data/windows/launcher.pid`；正常退出会删除，异常退出的旧锁会在下次启动时检查。

**本方案直接以你的 `db/seed-data.sql` 初始化 Windows 数据库，不需要再导出当前 Mac 的运行数据库。** seed 中包含的商品、价格、知识库、配置和历史记录会按文件内容导入；seed 未包含的后续变更不会自动同步。

后续双击启动时，现有导入脚本检测到 `public.products` 已有商品就会跳过 seed，保留部署后新增或修改的数据。即使原 `.env` 遗留 `FORCE_SEED=1`，双击启动也不会执行强制重灌。更新 seed 文件不会自动覆盖已运行的数据库。

SQL seed 不包含磁盘上的 PDF、图片等原始文件。如果需要下载原件或重新解析，需同时复制 seed 引用的资料文件并核对路径；已存入数据库的文本和向量随 seed 导入。浏览器登录在 Windows 上重新扫码。

## 5. 可选：PDF 和 OCR

文本客服、后台和 WhatsApp 通道不需要 Python。需要价格 PDF 解析或扫描件 OCR 时，再安装 Python 3.11 x64，并在项目目录执行：

```powershell
py -3.11 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r scripts/requirements-price-pdf.txt -r scripts/requirements-knowledge-ocr.txt
```

使用新的 Windows 虚拟环境。项目已支持 `.venv\Scripts\python.exe` 默认路径；也可以在 `.env` 显式配置：

```dotenv
PDF_PARSER_PYTHON=.venv/Scripts/python.exe
KNOWLEDGE_OCR_PYTHON=.venv/Scripts/python.exe
```

OCR 依赖较大且包含原生包，本次没有在 Windows 实机验证其安装结果；如果暂时不需要此功能，可以先跳过。

## 6. 常见问题

| 现象 | 处理方式 |
|---|---|
| 找不到 `node` | 安装 Node.js 22.19+，重新打开启动文件 |
| Docker 无法连接 | 打开 Docker Desktop，等引擎就绪；按官方安装页检查 WSL 2 |
| 提示使用 Windows containers | 将 Docker Desktop 切换到 Linux containers |
| 3000 端口占用 | 停止之前的应用实例，或修改 `.env` 的 `PORT`；启动器不会杀掉其他程序 |
| 找不到 Chrome | 安装 Chrome，或填写 Windows 的 `WHATSAPP_WEB_EXECUTABLE_PATH` |
| 数据库认证失败 | 核对 `.env` 两处密码与已有数据库卷的实际密码，不要为了修复登录而删除卷 |
| seed 文件缺失或导入失败 | 确认 `db/seed-data.sql` 完整，并与本项目数据库迁移版本兼容；修正错误后再次启动 |
| 后台正常、WhatsApp 不回复 | 查看通道连接状态和「人工转接」工单；转人工后会暂停自动回复，客户发送 `START` 可恢复 |
| 页面提示 Meta 未配置 | 仅用本地 WhatsApp Web 时可以不配 Meta 发送凭证；通道状态应查看 WhatsApp Web 项 |
| 常驻后台或无人值守需求 | 此入口需要保留桌面和启动窗口；正式值守方案需单独配置进程监管和开机启动 |

扫码通道仍是非官方接入，部署到 Windows 不会改变其账号风险，沿用项目独立测试号码的要求。参见 [WhatsApp Web 通道说明](whatsapp-web.md)。

验证边界：启动器的配置生成、路径选择、数据库配置校验、重复启动、端口冲突和 seed 非强制导入逻辑有自动化测试；当前开发环境为 macOS，Windows 双击启动、扫码和完整收发仍需目标机器验收。

2026-10-28 已在独立临时 PostgreSQL 数据库验证当前 seed：成功导入 226 个商品，再次启动导入步骤会跳过，额外写入的数据保持不变；测试数据库已删除，原运行数据库未改动。

同日已在 macOS 按相同顺序执行本地部署：`npm ci --include=dev`、后台构建和类型检查、Compose PostgreSQL 健康检查、非强制 seed、Node 服务与 Chrome 启动。现有库的 227 个商品被保留；健康接口、后台页面和静态资源均返回 200，WhatsApp 恢复 `connected`，后台 AI 实测返回问候语。部署与通道相关的 54 项测试通过。这验证了共享部署步骤，Windows `.cmd` 入口仍需 Windows 实机验收。
