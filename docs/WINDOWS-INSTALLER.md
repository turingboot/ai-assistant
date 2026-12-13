# Windows 桌面安装包

Windows 桌面版使用 Electron 和 NSIS 安装器，沿用网站版的后台和管理界面，WhatsApp 通道使用 `whatsapp-web.js`。

## 使用方式

1. 下载对应版本的 Windows x64 安装器（Release 文件名为 `AI-Assistant-Setup-<version>-x64.exe`），按向导安装。
2. 启动 AI Assistant，在控制台填写 API 地址、模型名称和 API Key，保存配置。
3. 全新安装会创建空的业务库。如果已有配套资料包，可以在服务停止时先点击「导入资料包」。也可以跳过此步，点击「启动服务」，再点击「打开管理后台」自行添加资料。
4. 在弹出的 WhatsApp 浏览器窗口中扫码。关联设备登录后开始接待。

安装包内置 Node.js、PostgreSQL 和 pgvector。无需安装 Docker 或编辑 `.env`。模型 API 和 WhatsApp 使用时需要联网。

从 0.1.3 起，应用优先使用标准安装目录中的 Google Chrome，通过独立的 WhatsApp 用户目录运行，不会使用个人浏览器的登录资料。如果系统没有 Chrome，首次启动服务会从 Google 下载匹配版本的 Chrome for Testing，校验大小和 SHA-256 后解压到用户数据目录的 `browser/`，后续会复用缓存。下载期间可点击「取消准备」。如果网络无法访问 Google 下载站，请先自行安装 Chrome 再启动服务。

安装包不携带原电脑的 API Key、后台密码或网站版 `.env`。数据库密码、后台账号和后台密码在本机首次保存设置时随机生成，端口自动选择。原电脑的数据库地址、文件路径和 WhatsApp 登录目录不复制到新机器。

应用使用 Windows 当前用户的系统凭据加密能力保存手动填写的设置。已有设置不会因重装/升级而被覆盖。桌面内打开后台会自动认证，控制台也可复制本机生成的账号。

## 可选的离线资料包

全新安装只创建数据库结构和系统必需的字段、文档模板与提示语，不附带商品、价格、FAQ、业务知识、历史对话或转人工记录。升级和重装保留本机已有数据。

1. 把单独提供的 `.aicatalog` 文件复制到 Windows 电脑，保持原文件格式。
2. 在桌面控制台保存配置。如果服务正在运行，先点击「停止服务」。
3. 点击「导入资料包」，选择文件。导入使用本机独立数据库，无需启动 WhatsApp 或 Chrome。
4. 本机已有商品、价格、知识文档或 FAQ 中的任意一项时，程序会自动跳过整个资料包，保留原有内容。看到导入完成或已跳过的提示后，点击「启动服务」。需要增补资料时，可以使用后台的「AI 导入助手」。

配套资料包包含商品、价格、知识文档和 FAQ。它不携带模型设置、历史消息、日志、审核任务或向量缓存。只接受与客户端内置 SHA-256 匹配的内容，不能用压缩或重命名的任意 SQL 文件代替。写入在一个事务内完成，失败会回滚。

维护人员可在有原始资料的 Git 工作区运行 `npm run desktop:catalog`，文件输出到 `dist/catalog/`。只向有权访问业务资料的人单独交付。公开安装器、更新附件和 GitHub Actions 下载包都不包含该文件。修改资料后需要重新审核内容并在新版本中更新认可的摘要。源码归档通过 `export-ignore` 排除原始预置库。

打包检查会拒绝遗留的 `bootstrap.json`、`.env` 和本机加密设置文件。模型密钥在安装后由用户填写并保存在本机。

## 日常使用和数据

- 登录 Windows 后自动启动时，已配置的应用直接驻留托盘，打开控制台时才创建窗口。服务运行中关闭控制台可释放窗口占用的内存，后台继续运行。悬停在托盘图标上可查看当前状态。控制台隐藏或最小化时，等待扫码、连接中断或后台异常会触发系统通知，点击通知可返回控制台。重复读到相同状态不会重复提醒。通知受 Windows 系统设置影响。
- 控制台分别显示本地数据库、客服后台和 WhatsApp 的状态。数据库显示启动和停止结果。后台每 3 秒查询一次 WhatsApp，连续 3 次读取失败才显示「状态未知」。如果后台明确报告断开，控制台会立即提示。
- 连接异常时，先检查网络，再点击「重启服务」。请先保存管理后台中的修改。应用将按顺序关闭管理窗口、客服后台、WhatsApp 浏览器和本地数据库，保留登录目录。确认原服务正常停止后才会启动新服务，并重新打开原先开启的管理窗口。如出现二维码，请重新扫码。
- 需要协助时，点击「复制诊断信息」可将应用版本、系统类型、时间和当前状态复制到剪贴板。摘要不含密钥、接口地址、日志或客户数据，不会自动发送。「复制后台账号」包含登录凭据，请勿与诊断信息一起分享。
- 在控制台停止服务后可修改主模型、更新源和登录 Windows 后自启设置。已有密钥时，修改 API 的协议、主机或端口需要重新填写密钥。新服务无需密钥时，勾选「清除已保存的密钥」后保存。同一来源下只修改模型或路径，留空可沿用原密钥。
- 退出请使用托盘菜单。正常退出会等待服务停止，遇到错误时可返回控制台检查后重试。异常退出后，下次启动会尝试恢复属于应用自己的数据库。
- 后台和 PostgreSQL 仅监听 `127.0.0.1`。端口动态分配，避免与原网站版的 `3000`、`25432` 冲突。
- 数据位置：Windows 当前用户 `%APPDATA%\AI Assistant`（Electron `userData`）。`settings.enc` 是加密设置，`postgres/` 是数据库，`data/whatsapp-web/` 是登录状态，`logs/` 是日志。
- 升级和卸载保留数据目录。数据库主版本不匹配时拒绝启动，要求显式迁移，不会自动删库。
- 启动时只运行结构迁移，不检查或恢复示例商品。清空资料后重启仍保持为空。
- 如果已有数据库，但 `settings.enc` 丢失或损坏，应用会阻止创建新口令。请保留整个数据目录，在原电脑上使用原 Windows 用户从备份恢复匹配的 `settings.enc`，再启动应用。
- 需要手动备份时，先从托盘完全退出应用，再复制整个数据目录。加密配置绑定当前系统用户，迁移到另一台电脑需要重新导入配置并扫码。

安装包面向 Windows x64。Python 价格 PDF 解析和扫描件 OCR 组件暂未内置。当前安装器未使用 Windows Authenticode 证书签名。

## 在线升级

安装版启动后会在后台检查更新。也可从控制台或托盘选择「检查更新」，查看新版说明后点击「下载更新」。下载可取消，稍后继续时，支持 HTTP Range 的服务器可以续传。下载完成后程序校验大小和 SHA-256，并在安装前再次校验安装包。

从 0.1.3 起，客户端优先复用 NSIS 保存在 `%LOCALAPPDATA%\ai-assistant-desktop-updater\installer.exe` 的安装包。客户端下载新版的 `.exe.blockmap` 并核对清单中的大小和 SHA-256，在单独的 Node 进程里计算旧包分块。只有差异足够小时才使用 HTTP Range 请求更新的部分，合并后仍要校验整个 EXE。没有可用缓存或索引、服务器不支持分段下载、分块重建失败时自动改为下载完整包。已经开始的下载优先从断点续传。旧版客户端仍能按原流程下载完整包。

点击「重启并安装」并确认后，应用关闭管理窗口，按后台、WhatsApp Chrome、PostgreSQL 的顺序停止服务，再启动 NSIS 安装向导。停止服务失败会中止安装。升级保留数据库、加密设置和 WhatsApp 登录目录。若控制台提示当前版本低于在线升级门槛，请从发布方取得新版安装器，完全退出旧程序后手动升级。

默认清单位于 `https://github.com/turingboot/ai-assistant/releases/latest/download/manifest.json`。客户端使用匿名下载，默认源需要公开可读的 Release。设置中的「更新源」可填写镜像的完整 HTTPS 清单地址，留空恢复默认值。本地调试也可使用 HTTP 回环地址（`127.0.0.1`、`localhost` 或 `[::1]`）。环境变量 `DESKTOP_UPDATE_URL` 优先于已保存地址。镜像需按原名提供清单、清单指定的安装包、同名附加 `.blockmap` 后缀的索引及启用签名时的 `manifest.json.sig`，并保留清单原始字节。

## 生成安装包：本地 Windows 构建

这部分只供维护者使用，客户只拿最终 `.exe`。

准备 Windows x64、Node.js 22.22.0 和 Visual Studio 2022 C++ Build Tools。在 **x64 Native Tools Command Prompt for VS 2022** 中进入源码目录，然后执行（无需准备 `.env`）：

```bat
npm ci
npm run desktop:prepare
npm run desktop:vendor:windows
npm run desktop:package:windows
node scripts/desktop/build-update-manifest.mjs
```

构建输出在 `dist/installer/`，其中包含 `AI Assistant-Setup-<version>-x64.exe`、对应的 `.exe.blockmap` 和 `manifest.json`。根目录与 `desktop/` 下两个 `package.json` 的版本必须相同。生成器支持 `--dir` 指定仅含一个安装器的输出目录，`--notes` 或环境变量 `RELEASE_NOTES` 提供逐行发布说明，`--min-version` 或环境变量 `MIN_UPGRADEABLE_VERSION` 指定允许在线升级的最低客户端版本。

日常默认直接打包供下载安装测试。需要完整验证时，再额外运行 `npm run typecheck`、`npm run test:desktop` 和 `npm run desktop:smoke`；GitHub Actions 也提供完整验证开关。

`desktop:prepare` 清理旧构建目录，编译后台、管理界面和手动导入工具，复制数据库迁移、剧本，按锁文件安装 Windows 生产依赖。打包前后检查禁止携带业务 SQL、资料包或旧的自动导入脚本。打包时排除源码映射，Electron 只保留简体中文、繁体中文和美国英语。

后台的 `node_modules` 通过独立资源映射打包，保留嵌套依赖和原生模块。打包前、打包后和服务启动前均检查声明的依赖确实位于后台目录，禁止借用源码目录的依赖。0.1.1 修复了 0.1.0 安装后找不到 `dotenv` 的问题；升级时先从托盘退出旧程序，再运行新版安装包，原有配置和数据保留。

下表列出了 `desktop:vendor:windows` 准备的运行组件。

| 组件 | 版本 / 来源 |
|---|---|
| Node.js | 22.22.0，官方 Windows x64 ZIP |
| PostgreSQL | 16.15-5，EDB 官方 binaries ZIP |
| pgvector | 0.8.1，官方源码，在本机编译匹配 PostgreSQL |
| Chrome for Testing | 只记录与 Puppeteer 匹配的版本、大小和 SHA-256，客户端按需下载 |
| Visual C++ runtime | 构建机 x64 CRT，以应用本地 DLL 方式随 PostgreSQL 携带 |

Node、PostgreSQL、pgvector 下载有固定 SHA-256 校验。第三方组件随包保留相应许可文件。构建时会读取官方 Chrome 压缩包计算校验值，安装包不包含浏览器本体。

## GitHub Actions 构建

在 Actions 中选择 `Windows desktop installer` 并点击 Run workflow。默认快速打包，`full_validation` 与 `publish_release` 均关闭。工作流在 Windows 2022 上编译后台、准备运行环境、检查依赖和私有配置，生成 NSIS 安装器与更新清单。下载用 artifact 保留 7 天，包含安装器、`.exe.blockmap`、`.sha256`、`manifest.json` 及可选签名。CI 将文件名中的空格替换为连字符，确保清单中的文件名与 Release 附件一致。

需要发布时，手动勾选 `publish_release`，可在 `release_notes` 填写逐行更新说明。推送匹配 `v*` 的标签也会触发打包和发布，标签必须等于 `v<package.json 版本>`。工作流使用 `GITHUB_TOKEN` 的内容写权限创建或更新该标签的 GitHub Release 并上传上述文件。Release 的可见性由仓库决定。若构建仓库私有，可将相同文件放在客户端可匿名读取的可信 HTTPS 镜像上。

**可选完整验证**：仅在需要时勾选 `full_validation`。它会额外运行上述测试，实际执行安装器，将应用安装到源码目录之外的临时目录（含空格路径），从安装后的资源启动后台并复测；还会启动安装后的 Electron，验证手动配置、Windows 加密保存、服务启动、WhatsApp 二维码、后台认证和停止服务。完整验证通过后上传产物。

冒烟检查使用临时空库和新的浏览器目录，验证空库启动、迁移、pgvector 扩展、后台健康、静态资源、认证拦截、WhatsApp 二维码以及停止与重启后仍为空库。不会扫码登录或发送 WhatsApp 消息。测试需要能访问 WhatsApp Web。

### 可选的 Ed25519 清单签名

默认公钥为空，客户端通过 HTTPS 获取清单，并按清单中的大小和 SHA-256 校验安装器。若要让客户端验证发布方身份，先用 OpenSSL 在受控环境生成密钥对。

```sh
openssl genpkey -algorithm ED25519 -out update-private.pem
openssl pkey -in update-private.pem -pubout -out update-public.pem
```

将 SPKI 公钥 PEM 内置到 `desktop/updater.mjs` 的 `DEFAULT_UPDATE_PUBLIC_KEY_PEM`，再构建分发给客户的桌面程序。把 PKCS8 私钥 PEM 原文（含换行）保存到 Actions Secret `UPDATE_SIGNING_PRIVATE_KEY`，仅生成清单的步骤读取私钥。本地生成签名时可通过同名环境变量传入。私钥应保存在源码、安装包与发布附件之外。

生成器对 `manifest.json` 的实际 UTF-8 字节签名，将 Base64 编码的分离签名写入 `manifest.json.sig`。内置公钥的客户端对每次检查强制验签，缺少签名或校验失败会阻止更新。轮换密钥时，先用旧私钥签署包含新公钥的过渡版本，让客户端先安装该版本，再切换到新私钥签署后续发布。

## 开发与验证状态

`npm run desktop:dev` 使用独立的 `AI Assistant Dev` 数据目录；首次启动也通过控制台手动配置，已有本机配置继续保留。开发时需要先准备 `dist/desktop/backend` 和 `dist/desktop/vendor/manifest.json`；manifest 的 `node`、`postgres`、`chrome` 在开发模式可指向本机运行时。所用 PostgreSQL 必须安装对应版本的 pgvector；启动时会提前检查，缺失时明确报错。Windows 打包校验明确拒绝 Mac/Linux 依赖或绝对运行时路径。

修改桌面主进程代码后，要退出托盘中的应用再重新运行 `npm run desktop:dev`；只刷新窗口会更新页面，不会重新载入主进程的配置逻辑。macOS 开发数据默认位于 `~/Library/Application Support/AI Assistant Dev`，不放在临时预览目录中。

本机检查覆盖空库首次启动、单独导入、错误资料包拦截、重复导入保护、重启保留和打包隐私检查。

当前开发机器是 macOS。Windows 安装后的后台和桌面启动、DPAPI 可通过工作流的 `full_validation` 验收；默认快速打包成功只代表构建完成，不代表执行了完整安装测试。交互式安装 / 卸载和 Windows 登录自启仍须实机验收。

技术参考：[Electron NSIS](https://www.electron.build/nsis.html)、[PostgreSQL Windows binaries](https://www.enterprisedb.com/download-postgresql-binaries)、[pgvector Windows 编译](https://github.com/pgvector/pgvector#windows)。
