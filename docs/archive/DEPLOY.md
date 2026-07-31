# 部署文档

> 面向运维/技术负责人。业务侧使用说明见 `TRAINING.md`。

## 一、部署前需要准备什么

| 项目 | 说明 |
|---|---|
| 一台服务器 | 1 核 2G 起步即可(单进程 + SQLite);需要公网 IP |
| 一个域名 | 必须能解析到这台服务器。**Meta 要求 webhook 是 HTTPS 且证书有效**,不能用 IP |
| Meta 开发者账号 | 用于创建 WhatsApp 应用、拿测试号与正式号凭证 |
| 模型 API Key | 大脑用。按所选 provider 申请:Anthropic(platform.claude.com)、DeepSeek(platform.deepseek.com)等 |
| Docker + Docker Compose | 服务器上装好即可,版本无特殊要求 |

## 二、环境变量

复制 `.env.example` 为 `.env` 并填写。

### 必填

| 变量 | 从哪来 | 说明 |
|---|---|---|
| `WHATSAPP_VERIFY_TOKEN` | **自己定** | 任意字符串(建议 32 位随机)。填到 Meta 后台 webhook 配置里,两边必须一致 |
| `WHATSAPP_APP_SECRET` | Meta 后台 → 应用 → 设置 → 基本 → 应用密钥 | 用于验证每个 webhook 请求确实来自 Meta。**未配置时服务会拒收所有 webhook** |
| `WHATSAPP_ACCESS_TOKEN` | Meta 后台 → WhatsApp → API Setup | 测试阶段是 24 小时临时令牌;正式上线需换成永久令牌 |
| `WHATSAPP_PHONE_NUMBER_ID` | 同上 | 注意是 Phone number **ID**,不是电话号码本身 |
| 模型 API Key | 按 `MODEL` 选定的 provider 填:`ANTHROPIC_API_KEY` / `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` 等,只需填一个 | |
| `ADMIN_PASSWORD` | **自己定** | 管理后台密码。未配置则后台不挂载 |

### 可选

| 变量 | 默认值 | 说明 |
|---|---|---|
| `MODEL` | `anthropic/claude-opus-4-8` | 写法 `provider/模型id`,如 `deepseek/deepseek-v4-pro`。省略 provider 时默认 anthropic。更换模型后需重跑对抗测试(见下) |
| `SHOP_NAME` | `本店` | 机器人自我介绍用;也可在后台设置页改 |
| `PORT` | `3000` | |
| `DB_PATH` | `data/app.sqlite` | |
| `LOG_LEVEL` | `info` | 排障时可设 `debug` |

**回复节奏、回复/多轮策略等业务参数不在这里** —— 它们在管理后台的「设置」页,改完立即生效,不需要重启。

## 三、首次部署

```bash
git clone <仓库地址> ai-assistant && cd ai-assistant

cp .env.example .env
vi .env                      # 填写上表中的必填项

vi Caddyfile                 # 把 your-domain.com 换成实际域名

docker compose up -d --build
docker compose logs -f assistant   # 看到 "listening" 即启动成功
```

灌入演示数据(可选,便于培训与验收):

```bash
docker compose exec assistant npx tsx scripts/seed.ts
```

## 四、在 Meta 后台注册 webhook

1. Meta 开发者后台 → 你的应用 → WhatsApp → Configuration
2. Callback URL 填 `https://你的域名/webhook`
3. Verify Token 填 `.env` 里的 `WHATSAPP_VERIFY_TOKEN`(必须一致)
4. 点 **Verify and save** —— 成功说明握手通过
5. 在 Webhook fields 里订阅 **messages**

验证链路:

```bash
curl https://你的域名/health                   # 应返回 ok
# 用手机给测试号发条消息,然后:
docker compose logs assistant | grep "inbound message"
```

## 五、日常运维

```bash
docker compose logs -f assistant          # 看日志
docker compose restart assistant          # 重启
docker compose up -d --build              # 更新代码后重新部署
```

管理后台:`https://你的域名/admin`(会自动跳到产品页),用户名 `admin`,密码是 `.env` 里的 `ADMIN_PASSWORD`。

后台里有一个**调试对话页** `/admin/chat`:在浏览器里直接和客服机器人聊天,走的是和真实客户完全相同的提示与工具,只是绕开 WhatsApp 通道与拟人延迟。用来调提示词、演示效果、上线前自查议价抗性都很方便,还会显示每轮调用了哪些工具。

### 备份

全部业务数据都在一个 SQLite 文件里,备份就是复制文件:

```bash
# 加到 crontab,每天凌晨备份并保留 30 天
0 3 * * * cd /path/to/ai-assistant && \
  docker compose exec -T assistant sh -c 'sqlite3 /app/data/app.sqlite ".backup /app/data/backup.sqlite"' && \
  cp data/backup.sqlite /backup/app-$(date +\%F).sqlite && \
  find /backup -name 'app-*.sqlite' -mtime +30 -delete
```

用 `.backup` 而不是直接 `cp` —— 数据库开着 WAL 模式,直接复制可能拿到不一致的快照。

### 回滚

```bash
git checkout <上一个可用版本>
docker compose up -d --build
# 若数据也需回滚:
docker compose stop assistant
cp /backup/app-2026-07-20.sqlite data/app.sqlite
docker compose start assistant
```

## 六、从测试号切换到正式号

**这一步取决于 Meta 的企业认证审核,不取决于代码。** 审核周期通常 1–3 周且不可控,建议尽早提交。

认证通过后:

1. 在 Meta 后台把正式号绑定到应用
2. 生成**永久**访问令牌(测试阶段的 24 小时令牌会过期)
3. 更新 `.env` 的 `WHATSAPP_ACCESS_TOKEN` 与 `WHATSAPP_PHONE_NUMBER_ID`
4. `docker compose up -d` 重启
5. 在 Meta 后台把 webhook 的 Callback URL 指到同一个地址(如果之前配的是测试号的)

**新号建议小流量起步**:第一周控制在每天 250 个会话以内,观察 Meta 后台的质量评分(Quality Rating),平稳后再逐级放开。

## 七、更换模型的注意事项

`MODEL` 是可配置的,但**换模型后必须重跑对抗测试**:

```bash
docker compose exec assistant npx vitest run test/e2e
```

原因:报价数字由规则引擎算,换模型不影响;但「拒绝议价」「不编造业务事实」「跟随客户语言」这些属于话术层面,不同模型表现不同。对抗测试就是为此设的闸门。

## 八、常见问题排查

| 现象 | 可能原因 | 怎么查 |
|---|---|---|
| Meta 后台 Verify 失败 | Verify Token 两边不一致;域名没解析到本机;证书未就绪 | `curl https://域名/health`;`docker compose logs caddy` |
| 收不到消息 | 没订阅 messages 字段;`WHATSAPP_APP_SECRET` 填错导致验签失败 | `docker compose logs assistant \| grep -E "signature\|inbound"` |
| 客户收不到回复 | 访问令牌过期;超出 24 小时客服窗口 | 日志里搜 `outbound not sent`,会写明原因 |
| 回复很慢 | 并发上限设太低,或模型本身慢 | 调 `MAX_CONCURRENT_TURNS`;日志里看每轮耗时 |
| 报价不对 | 价格规则录错 | 去后台产品页核对档位;注意档位是闭区间且不能重叠 |
| 后台打不开 | `ADMIN_PASSWORD` 未配置 | 日志里会有 "管理后台未挂载" |
| **改了环境变量但行为没变** | 进程没重启(见下方「环境变量不生效」) | 看启动日志里的 `model` / `db` 是不是你期望的值 |
| 模型报「No API key found for X」 | X 不是你配的 provider,说明 `MODEL` 没生效 | 同上,先看启动日志确认加载的是哪个模型 |

### 环境变量不生效:先确认进程真的重启了

这是开发期最容易踩的坑。**改环境变量必须重启进程**——`tsx watch` 只监视代码文件,
改了 `.env` 或命令行变量后它不会重新读取,老进程会一直用启动时的那份环境。

症状:明明配了 `MODEL=deepseek/...`,却报 `No API key found for anthropic`。

排查顺序:

```bash
# 1. 看端口上是谁在跑(可能有残留的旧进程占着)
lsof -ti:3000

# 2. 看启动日志里实际加载的模型与数据库
#    这一行是判断依据,不要凭命令行猜
#    {"port":3000,"model":"deepseek/deepseek-v4-pro","db":"data/app.sqlite","msg":"...listening..."}

# 3. 确认不符就杀掉重启
kill $(lsof -ti:3000)
```

启动日志里的 `model` 与 `db` 两个字段就是为此设的——它们如实反映进程**实际**在用什么,
而不是你以为它在用什么。

日志里的关键字:`inbound message`(收到)、`outbound not sent`(发送被拒,附原因)、`turn failed`(处理出错)、`webhook signature invalid`(验签失败)。

## 九、安全须知

- `.env` 含全部密钥,**不要提交到 git**(已在 `.gitignore` 里)
- 应用端口只绑定在 `127.0.0.1`,公网流量一律经 Caddy,不要直接暴露 3000 端口
- 管理后台是单密码认证(V1.0 范围),请用强密码,并考虑在 Caddy 层再加 IP 白名单
- 备份文件含客户对话记录,存储与传输请注意合规
