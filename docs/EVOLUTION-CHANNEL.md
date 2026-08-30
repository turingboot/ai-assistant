# Evolution API QR 通道

本项目保留 Meta Cloud API 为正式通道，并可选接入一个由 Evolution API 管理的 QR 号码。Evolution 只负责 WhatsApp Web 收发；Dispatcher、Pi Agent、商品、FAQ、报价与会话历史仍由本服务处理。

> QR/Baileys 是非官方 WhatsApp Web 接入，存在断线和账号限制风险。使用独立号码，不要把现有 Meta Cloud API 生产号码同时拿去扫码。

## 应用配置

```dotenv
EVOLUTION_ENABLED=true
EVOLUTION_BASE_URL=http://evolution:8080
EVOLUTION_API_KEY=<至少 32 位随机值>
EVOLUTION_INSTANCE=customer-service-qr
EVOLUTION_WEBHOOK_TOKEN=<至少 16 位随机值>
EVOLUTION_SEND_MIN_INTERVAL_MS=1200
EVOLUTION_BREAKER_FAILURE_THRESHOLD=3
EVOLUTION_BREAKER_COOLDOWN_MS=300000
```

入站地址：

```text
POST https://<assistant-domain>/webhook/evolution
Authorization: Bearer <EVOLUTION_WEBHOOK_TOKEN>
```

只订阅 `MESSAGES_UPSERT` 和 `CONNECTION_UPDATE`。配置已创建实例的 webhook：

```bash
curl -X POST "https://<evolution-domain>/webhook/set/customer-service-qr" \
  -H "apikey: <EVOLUTION_API_KEY>" \
  -H "content-type: application/json" \
  -d '{
    "webhook": {
      "enabled": true,
      "url": "https://<assistant-domain>/webhook/evolution",
      "byEvents": false,
      "events": ["MESSAGES_UPSERT", "CONNECTION_UPDATE"],
      "headers": {"Authorization": "Bearer <EVOLUTION_WEBHOOK_TOKEN>"}
    }
  }'
```

不要把真实 token 写进 shell 历史或提交到 Git；生产操作时通过安全的环境变量或 Railway Variables 注入。

## 本地 Docker

在 `.env` 中补全：

```dotenv
EVOLUTION_ENABLED=true
EVOLUTION_API_KEY=<随机值>
EVOLUTION_INSTANCE=customer-service-qr
EVOLUTION_WEBHOOK_TOKEN=<随机值>
EVOLUTION_POSTGRES_PASSWORD=<随机值>
EVOLUTION_PUBLIC_URL=http://127.0.0.1:8080
```

然后照常执行：

```bash
npm run deploy:local
```

部署脚本会自动叠加 `docker-compose.evolution.yml`，启动 Evolution、它自己的 PostgreSQL 和 Redis。Evolution 管理页面位于 `http://127.0.0.1:8080/manager`；创建 `customer-service-qr` 实例并扫码后，再设置上面的 webhook。

逐步命令、Manager 选型和现网地址见 [RAILWAY-DEPLOY.md](./RAILWAY-DEPLOY.md)。

## Railway 拆分

同一 Railway Project 建议包含：

1. `ai-assistant`：本仓库 Dockerfile。
2. `evolution-api`：镜像 `evoapicloud/evolution-api:v2.3.7`，端口 `8080`，挂载持久卷 `/evolution/instances`。
3. `evolution-redis`：Redis 服务。
4. `evolution-postgres`：独立 PostgreSQL，避免与业务数据库混表。

Assistant 的 `EVOLUTION_BASE_URL` 使用 Railway 私网地址：

```text
http://evolution-api.railway.internal:8080
```

Evolution 的关键变量：

```dotenv
SERVER_TYPE=http
SERVER_PORT=8080
SERVER_URL=https://<evolution-public-domain>
AUTHENTICATION_API_KEY=<EVOLUTION_API_KEY>
DATABASE_PROVIDER=postgresql
DATABASE_CONNECTION_URI=<evolution-postgres private URL>
CACHE_REDIS_ENABLED=true
CACHE_REDIS_URI=<evolution-redis private URL>
CACHE_REDIS_SAVE_INSTANCES=true
DEL_INSTANCE=false
```

发布顺序：Evolution PostgreSQL/Redis → Evolution API → 创建实例并扫码 → 设置 webhook → 开启 Assistant 的 `EVOLUTION_ENABLED=true`。任何 QR 故障只需把该开关改为 `false`；Meta webhook `/webhook` 不受影响。

## 运行边界

- 第一版只处理一对一文本消息；群组、图片、语音和文档会被安全忽略。
- `fromMe=true` 一律忽略，防止机器人回复自己形成循环。
- Evolution 失败的 webhook 返回 `503` 触发重试；数据库的跨通道幂等键阻止重复 Agent turn。
- Meta 继续保持签名通过后恒 `200` 的既有约束。
- 同一 Evolution 实例的物理发送严格串行，默认至少间隔 1.2 秒；这只削平并发尖峰，不额外拉长 Agent 的正常思考延迟。
- Meta 与 Evolution 共用 23.5 小时客服窗口；过期积压会标记为 `expired`，不会在服务恢复后突然补发。
- 回复先写入 `outbound_jobs`，成功送达后才把对应入站标记为 `processed`。明确的 429/5xx 会退避；超时或部分分段成功属于结果不确定，不自动重发以避免重复消息。
- 连续三次可重试失败默认熔断 5 分钟；401/403、限流、断线和队列状态会反映在后台通道状态中。
- `STOP`/退订、`START`/恢复和明确找人工在 Agent 之前执行，状态持久化在会话上；人工工单处理完成后由后台恢复机器人。
- 后台“系统设置 → 消息通道”显示配置、连接、发送队列与熔断状态，不展示 API Key、二维码或会话密钥。
