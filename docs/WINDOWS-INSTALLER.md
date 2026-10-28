# Windows 私有安装包

分支：`codex/windows-desktop-installer`。第一版使用 Electron + NSIS 安装器，后台和管理界面继续使用现有网站版，WhatsApp 通道继续使用 `whatsapp-web.js`。

## 使用方式

1. 运行 `AI Assistant-Setup-0.1.0-x64.exe`，按向导安装。
2. 启动 AI Assistant。它自动读取包内的网站版配置，初始化独立数据库，导入 `db/seed-data.sql`，启动后台并打开现有网站管理界面。
3. 在弹出的 WhatsApp 浏览器窗口中扫码。关联设备登录后开始接待。

用户不需要安装 Node.js、Docker、PostgreSQL 或 Chrome，也不需要编辑 `.env`、填写模型参数。安装包本身包含运行环境；模型 API 和 WhatsApp 使用时需要联网。

预配置带入网站版的主模型、备用模型、OpenAI 兼容参数、embedding、搜索配置、店铺名和后台账号密码。数据库密码会为新机器独立生成；端口自动选择；浏览器路径使用包内版本。原电脑的数据库地址、文件路径和 WhatsApp 登录目录不复制到新机器。

首次读取预配置后，应用使用 Windows 当前用户的系统凭据加密能力保存设置。已有设置不会因重装/升级而被覆盖。原网站版后台账号密码可以继续使用；桌面内打开后台会自动认证，控制台也可复制账号。

**这是包含本人 API 配置和业务 seed 的私有安装包。不要公开上传安装包。** Git 中只有配置导入代码，不提交实际密钥。包内 `bootstrap.json` 是可读取的私有配置；安装器不等于密钥保险箱，不能把带有自己的付费密钥的包作为公开发行版。

## 日常使用和数据

- 关闭控制台窗口会进入系统托盘。托盘可打开控制台、管理后台或退出并停止服务。
- 在控制台可查看后台 / WhatsApp 状态、停止后修改主模型设置、查看日志、启用登录 Windows 后自启。
- 正常退出按后台 → 浏览器 → 数据库的顺序关闭。异常退出后，下次启动会尝试恢复属于应用自己的数据库。
- 后台和 PostgreSQL 仅监听 `127.0.0.1`。端口动态分配，避免与原网站版的 `3000`、`25432` 冲突。
- 数据位置：Windows 当前用户 `%APPDATA%\AI Assistant`（Electron `userData`）。`settings.enc` 是加密设置，`postgres/` 是数据库，`data/whatsapp-web/` 是登录状态，`logs/` 是日志。
- 升级和卸载保留数据目录。数据库主版本不匹配时拒绝启动，要求显式迁移，不会自动删库。
- 正常启动固定 `FORCE_SEED=0`。已有商品时跳过 seed；首次导入使用事务，失败可重新启动重试。
- 需要手动备份时，先从托盘完全退出应用，再复制整个数据目录。加密配置绑定当前系统用户，迁移到另一台电脑需要重新导入配置并扫码。

第一版面向 Windows x64。Python 价格 PDF 解析和扫描件 OCR 组件暂未内置；已有 seed 的资料和网站版基本管理、AI 对话、WhatsApp 通道可使用。第一版也没有自动更新服务或代码签名证书。

## 生成安装包：本地 Windows 构建

这部分只供维护者使用，客户只拿最终 `.exe`。

准备 Windows x64、Node.js 22.22.0 和 Visual Studio 2022 C++ Build Tools。在 **x64 Native Tools Command Prompt for VS 2022** 中进入源码目录，将网站版已经跑通的 `.env` 放到根目录，然后执行：

```bat
npm ci
npm run typecheck
npm run test:desktop
npm run desktop:prepare
npm run desktop:vendor:windows
npm run desktop:smoke
npm run desktop:package:windows
```

输出：`dist/installer/AI Assistant-Setup-0.1.0-x64.exe`。

`desktop:prepare` 编译后台及网站 UI，复制用户 seed、迁移、剧本，按锁文件安装 Windows 生产依赖，并从 `.env` 白名单导出私有配置到忽略目录 `dist/desktop/backend/bootstrap.json`。缺少配置会直接报错，不生成需要用户补参数的空配置包。

`desktop:vendor:windows` 下载并打包：

| 组件 | 版本 / 来源 |
|---|---|
| Node.js | 22.22.0，官方 Windows x64 ZIP |
| PostgreSQL | 16.15-5，EDB 官方 binaries ZIP |
| pgvector | 0.8.1，官方源码，在本机编译匹配 PostgreSQL |
| Chrome for Testing | 与锁定的 `whatsapp-web.js` / Puppeteer 对应的 Chrome 版本 |
| Visual C++ runtime | 构建机 x64 CRT，以应用本地 DLL 方式随 PostgreSQL 携带 |

Node、PostgreSQL、pgvector 下载有固定 SHA-256 校验。第三方组件随包保留相应许可文件。构建完成后不依赖客户机器的 Node、数据库服务或浏览器。

## GitHub Actions 构建

工作流：`.github/workflows/windows-installer.yml`，手动触发 `Windows desktop installer`。

维护者需在仓库 Actions secret 中配置 **`DESKTOP_BOOTSTRAP_ENV`**，内容为已跑通的网站版环境配置。只会带入 `desktop/profile-env.mjs` 明确列出的可迁移配置；主机路径、数据库地址和登录状态被排除。没有该 secret 时构建失败。

工作流在 Windows 2022 上编译 pgvector，运行测试、全新数据库冒烟检查，再生成 NSIS 安装器。打包后还会直接从 `win-unpacked/resources` 再跑一次冒烟检查。通过后提供安装器和 SHA-256 文件，artifact 保留 7 天；不会自动发布 Release。

冒烟检查只使用临时空库和新的浏览器目录：迁移、导入 seed、pgvector 扩展、后台健康、管理页面与静态资源、认证拦截、WhatsApp 二维码、停止 / 重启 / 数据保留。不会扫码登录或发送 WhatsApp 消息。测试需要能访问 WhatsApp Web。

## 开发与验证状态

`npm run desktop:dev` 使用独立的 `AI Assistant Dev` 数据目录，并在启动 Electron 前自动从网站版 `.env` 生成预置配置。开发时需要先准备 `dist/desktop/backend` 和 `dist/desktop/vendor/manifest.json`；manifest 的 `node`、`postgres`、`chrome` 在开发模式可指向本机运行时。所用 PostgreSQL 必须安装对应版本的 pgvector；启动时会提前检查，缺失时明确报错。Windows 打包校验明确拒绝 Mac/Linux 依赖或绝对运行时路径。

修改桌面主进程代码后，要退出托盘中的应用再重新运行 `npm run desktop:dev`；只刷新窗口会更新页面，不会重新载入主进程的配置逻辑。macOS 开发数据默认位于 `~/Library/Application Support/AI Assistant Dev`，不放在临时预览目录中。

本机验证：TypeScript 检查、桌面配置和生命周期测试、原 WhatsApp 回归测试；原生独立 PostgreSQL 初始化 / 重启保留；打包后台的临时数据库 seed 导入（226 商品）、管理 UI / 静态文件 / 认证、独立 WhatsApp 浏览器二维码、停止重启保留数据；Electron 控制台启动与隔离检查；自动导入网站配置后真实模型问候调用成功。

当前开发机器是 macOS，**Windows 原生构建、NSIS 安装 / 卸载、DPAPI 和 Windows 登录自启仍须在 Windows 实机或上述工作流验收**。没有把跨平台单元测试当成已完成 Windows 安装验证。

技术参考：[Electron NSIS](https://www.electron.build/nsis.html)、[PostgreSQL Windows binaries](https://www.enterprisedb.com/download-postgresql-binaries)、[pgvector Windows 编译](https://github.com/pgvector/pgvector#windows)。
