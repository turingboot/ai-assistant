# Railway 部署流程（Assistant + Evolution QR）

本文记录当前生产环境的实际发布方式：用 Railway CLI 上传本仓库，而不是 GitHub 自动部署。通道配置与安全边界见 [EVOLUTION-CHANNEL.md](./EVOLUTION-CHANNEL.md)。

当前生产入口：

| 服务 | 地址 |
|---|---|
| 客服 / 后台 | https://ai-assistant-production-dfc8.up.railway.app |
| Evolution Manager | https://evolution-api-production-c4d0b.up.railway.app/manager |

后台路径：`/admin`。Meta webhook：`/webhook`。Evolution webhook：`/webhook/evolution`。

---

## 会不会封号？

**官方 Meta Cloud API 通道：按规范运营，一般不会因为本仓库的接入方式被封。** 走 opt-in、23.5 小时客服窗口、质量分。这是生产默认通道。

**Evolution QR / Baileys 通道：有真实封号风险，而且没法投保或向 Meta 申诉成“官方接口”。**

原因：

- 扫码连的是 **WhatsApp Web 协议**（Baileys），不是 Meta 开放的 Cloud API。
- 这违反 WhatsApp 服务条款。Meta 可以不预警就限制、下线或永久封禁该号码。
- 封的是**手机号**，不是 Evolution 实例。号没了，客户认识的那个号码就没了。

不能消除风险，只能隔离损失：

1. **只用独立号码扫码。** 禁止把已经接在 Meta Cloud API 上的生产号再拿去扫 QR。
2. 小流量、真人节奏。本服务已有合并窗口和回复延迟；不要用这个号群发、冷触达、短时间海量模板。
3. 不要承诺 SLA。QR 还会断线，需要重新扫码。
4. 出问题只关 QR，不影响 Meta：把 `EVOLUTION_ENABLED` 改成 `false` 后 `railway redeploy --service ai-assistant --yes`。`/webhook` 仍按原纪律工作。

一句话：**正式客服用 Meta；QR 只当备用/试验号，并接受这个号可能被封。**

---

## 现网拓扑

同一 Railway Project `ai-assistant`、环境 `production`：

| 服务名 | 作用 | 说明 |
|---|---|---|
| `ai-assistant` | 本仓库 Dockerfile | CLI 上传，不是 GitHub 源 |
| `pgvector` | 业务库 | 商品、会话、FAQ；`FORCE_SEED=0` |
| `evolution-api` | `evoapicloud/evolution-api:v2.3.7` | 端口 8080，卷 `/evolution/instances` |
| `Postgres` | Evolution 专用库 | 不要和 `pgvector` 混表 |
| `Redis` | Evolution 缓存 | |

Assistant 访问 Evolution 只用内网：

```text
EVOLUTION_BASE_URL=http://evolution-api.railway.internal:8080
```

密钥只放 Railway Variables，不要写进 Git、README 或 shell 历史。

---

## 0. 前置

```bash
railway whoami
# 应登录到持有该项目的账号

cd /path/to/ai-assistant
railway status
# Project: ai-assistant
# Environment: production
# Linked service: ai-assistant
```

未链接时：

```bash
railway link
railway service link ai-assistant
```

本机 Node 不参与镜像构建。镜像内会 `npm ci`、装 OCR Python、再 `npm run admin:build`。`public/admin-ui` 以镜像构建结果为准。

---

## 1. 发布客服本体

工作区干净后再传，避免把未提交改动漏掉。Railway 吃的是**当前目录**，不看 `git push`。

```bash
git status
railway up --ci --yes -m "deploy: <一句话原因>"
```

启动不会再重建 COA/HPLC chunks、文档事实或全量标签，也不会重复把当前价格回写到产品表。资料导入和价格发布会在写入时增量更新对应记录；因此普通代码部署应很快开始监听端口。

只有解析器或分块规则升级时，才递增 `KNOWLEDGE_PIPELINE_VERSION`。应用会在 HTTP 监听成功后，通过数据库租约在后台执行一次升级，多实例不会重复执行。需要人工强制全量整理时，在能访问目标 `DATABASE_URL` 的维护环境中明确执行：

```bash
npm run knowledge:rebuild -- --confirm
```

该命令会重建全部知识派生数据，不能放进常规部署或启动命令。

构建大约 2–5 分钟（OCR 层未命中缓存会更久）。`--ci` 在构建结束后退出；新容器还要执行迁移和轻量启动检查，监听前可能短暂返回 502。若构建完成后持续 30 秒仍未恢复，应立即查日志，而不是等待知识库重建。

确认：

```bash
railway service list
railway logs --service ai-assistant -n 80
curl -sS https://ai-assistant-production-dfc8.up.railway.app/health
# 期望: ok
```

启动成功时日志类似：

```text
Database already has N products; skipping seed import.
ai-assistant listening — Meta webhook at /webhook
```

若已打开 Evolution，末尾会多 `, Evolution webhook at /webhook/evolution`。

`FORCE_SEED` 必须保持 `0`。设成 `1` 会清空业务表再灌种子。

只改了环境变量、代码镜像没变时，用 **redeploy**，不要只用 restart：

```bash
railway redeploy --service ai-assistant --yes --json
```

`railway restart` 常常还是旧环境快照，表现为 `EVOLUTION_ENABLED=true` 已写入 Variables，但 `/webhook/evolution` 仍 404。

---

## 2. 第一次接 Evolution：加配套服务

已有 `evolution-api` / `Postgres` / `Redis` 则跳到第 3 节。

```bash
railway add --database postgres --service evolution-postgres --json
railway add --database redis --service evolution-redis --json
```

模板服务名可能是 `Postgres`、`Redis`，后面变量引用按**实际服务名**：

```text
${{Postgres.DATABASE_URL}}
${{Redis.REDIS_URL}}
```

生成密钥（只保存在 Railway，不要提交）：

```bash
openssl rand -hex 32   # AUTHENTICATION_API_KEY / EVOLUTION_API_KEY
openssl rand -hex 16   # EVOLUTION_WEBHOOK_TOKEN，至少 16 位
```

创建 Evolution API：

```bash
railway add --image evoapicloud/evolution-api:v2.3.7 --service evolution-api --json \
  --variables "PORT=8080" \
  --variables "SERVER_TYPE=http" \
  --variables "SERVER_PORT=8080" \
  --variables 'SERVER_URL=https://${{RAILWAY_PUBLIC_DOMAIN}}' \
  --variables "AUTHENTICATION_API_KEY=<上一步的 64 位 hex>" \
  --variables "DATABASE_ENABLED=true" \
  --variables "DATABASE_PROVIDER=postgresql" \
  --variables 'DATABASE_CONNECTION_URI=${{Postgres.DATABASE_URL}}' \
  --variables "DATABASE_CONNECTION_CLIENT_NAME=evolution" \
  --variables "DATABASE_SAVE_DATA_INSTANCE=true" \
  --variables "DATABASE_SAVE_DATA_NEW_MESSAGE=true" \
  --variables "DATABASE_SAVE_MESSAGE_UPDATE=true" \
  --variables "CACHE_REDIS_ENABLED=true" \
  --variables 'CACHE_REDIS_URI=${{Redis.REDIS_URL}}' \
  --variables "CACHE_REDIS_PREFIX_KEY=evolution-cache" \
  --variables "CACHE_REDIS_SAVE_INSTANCES=true" \
  --variables "CACHE_LOCAL_ENABLED=false" \
  --variables "DEL_INSTANCE=false" \
  --variables "CONFIG_SESSION_PHONE_CLIENT=AI Assistant" \
  --variables "CONFIG_SESSION_PHONE_NAME=Chrome"
```

挂会话卷、加公网域名（`volume add` 依赖当前 linked service）：

```bash
railway service link evolution-api
railway volume add --mount-path /evolution/instances --json
railway domain --port 8080 --json
railway service link ai-assistant
```

确认 Evolution 活着：

```bash
curl -sS https://evolution-api-production-c4d0b.up.railway.app/
# status=200, version=2.3.7
```

---

## 3. 打开 Assistant 的 Evolution 开关

在 `ai-assistant` 上设置（值与 `evolution-api.AUTHENTICATION_API_KEY` 相同）：

```bash
railway variable set --service ai-assistant --skip-deploys \
  EVOLUTION_ENABLED=true \
  EVOLUTION_BASE_URL=http://evolution-api.railway.internal:8080 \
  EVOLUTION_API_KEY=<与 AUTHENTICATION_API_KEY 相同> \
  EVOLUTION_INSTANCE=customer-service-qr \
  EVOLUTION_WEBHOOK_TOKEN=<至少 16 位随机值> \
  EVOLUTION_SEND_MIN_INTERVAL_MS=1200 \
  EVOLUTION_BREAKER_FAILURE_THRESHOLD=3 \
  EVOLUTION_BREAKER_COOLDOWN_MS=300000
```

然后必须 redeploy：

```bash
railway redeploy --service ai-assistant --yes --json
railway redeploy --service evolution-api --yes --json
```

等知识库重建结束后：

```bash
curl -sS https://ai-assistant-production-dfc8.up.railway.app/health
# ok

curl -sS -X POST https://ai-assistant-production-dfc8.up.railway.app/webhook/evolution
# 401 unauthorized  → 路由已挂（还没带 Bearer，符合预期）
# 404               → 开关没进进程，再 redeploy
```

日志应包含：

```text
ai-assistant listening — Meta webhook at /webhook, Evolution webhook at /webhook/evolution
```

---

## 4. Manager 登录、建实例、扫码

打开 https://evolution-api-production-c4d0b.up.railway.app/manager

| 字段 | 填什么 |
|---|---|
| Server URL | `https://evolution-api-production-c4d0b.up.railway.app` |
| API Key Global | Railway → `evolution-api` → `AUTHENTICATION_API_KEY` |

New instance：

| 字段 | 填什么 |
|---|---|
| Name | `customer-service-qr`（必须与 `EVOLUTION_INSTANCE` 一致） |
| Channel | **Baileys**。不要选 WhatsApp Cloud API，也不要选 Evolution |
| Number | 留空 |

Save 后用**独立号码**扫码：WhatsApp → 设置 → 已连接的设备 → 连接设备。

连上后 `connectionStatus` 为 `open`。可用 API 确认：

```bash
curl -sS "https://evolution-api-production-c4d0b.up.railway.app/instance/connectionState/customer-service-qr" \
  -H "apikey: <AUTHENTICATION_API_KEY>"
# {"instance":{"instanceName":"customer-service-qr","state":"open"}}
```

---

## 5. 配置实例 Webhook

扫码成功不等于客服能收到消息。必须把实例 webhook 指到 Assistant。

```bash
curl -X POST "https://evolution-api-production-c4d0b.up.railway.app/webhook/set/customer-service-qr" \
  -H "apikey: <AUTHENTICATION_API_KEY>" \
  -H "content-type: application/json" \
  -d '{
    "webhook": {
      "enabled": true,
      "url": "https://ai-assistant-production-dfc8.up.railway.app/webhook/evolution",
      "byEvents": false,
      "events": ["MESSAGES_UPSERT", "CONNECTION_UPDATE"],
      "headers": {"Authorization": "Bearer <EVOLUTION_WEBHOOK_TOKEN>"}
    }
  }'
```

`EVOLUTION_WEBHOOK_TOKEN` 来自 Railway `ai-assistant` 变量，须与 Bearer 完全一致。

也可在 Manager 里对该实例设置同一 URL、同一 Header、同一组事件。

配上之前 Evolution 里已有的历史消息**不会**补进客服，只有之后的新消息会进。

---

## 6. 验收

1. 用**另一部手机**给已扫码号码发 `hi`。扫码那台不要自己给自己发：`fromMe=true` 会被丢掉，避免机器人回自己。
2. Assistant 日志应有 `inbound message` 且 `channel=evolution`。
3. 客户应收到回复（受 23.5 小时窗口和价格 lint 约束，与 Meta 通道相同）。
4. 后台 **系统设置 → 消息通道**：Meta 显示配置状态，Evolution QR 在已连接时应为可用。
5. 第一版只处理一对一文本；群组、图片、语音、文档会忽略。

---

## 7. 日常发布与回滚

更新客服代码：

```bash
railway up --ci --yes -m "deploy: <原因>"
```

只改变量：

```bash
railway variable set --service ai-assistant --skip-deploys KEY=value
railway redeploy --service ai-assistant --yes --json
```

关掉 QR、只留 Meta：

```bash
railway variable set --service ai-assistant EVOLUTION_ENABLED=false
# 若 set 没有自动部署：
railway redeploy --service ai-assistant --yes --json
```

看日志：

```bash
railway logs --service ai-assistant -n 100
railway logs --service evolution-api -n 100
```

断线后重新扫码：打开 Manager → 实例 `customer-service-qr` → Connect / QR。webhook 一般还在，不必重配，除非实例被删了重建。

---

## 8. 排障

| 现象 | 原因 | 处理 |
|---|---|---|
| `/health` 502 一两分钟 | 启动时重建 COA/HPLC | 等 listening 日志 |
| `/webhook/evolution` 404 | `EVOLUTION_ENABLED` 没进进程 | `redeploy`，不要只 `restart` |
| `/webhook/evolution` 401 | 没带或带错 Bearer | 对一下 `EVOLUTION_WEBHOOK_TOKEN` |
| 扫了码但客服没消息 | 实例 webhook 未配 | 重做第 5 节 |
| 自己给自己发没回复 | `fromMe` 被忽略 | 换另一部手机发 |
| Manager 登录失败 | API Key 不是 Global Key | 用 `evolution-api` 的 `AUTHENTICATION_API_KEY` |
| Evolution 起不来 | 库或 Redis 引用错 | 检查 `DATABASE_CONNECTION_URI`、`CACHE_REDIS_URI` 的服务名 |
| 改了变量行为没变 | restart 用了旧快照 | `railway redeploy --service <name> --yes` |

---

## 9. 不要做的事

- 不要把 Meta 生产号拿去扫 Evolution QR。
- 不要把 API Key、Webhook Token 写进仓库或文档。
- 不要设 `FORCE_SEED=1` 到生产。
- 不要用 QR 号做营销群发。
- 不要把 Evolution 的 Postgres 和业务 `pgvector` 合成一个库。
