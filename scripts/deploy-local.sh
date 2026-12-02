#!/usr/bin/env bash
# 本地 Docker 一键部署：打包应用镜像，并与 PostgreSQL(pgvector) 一起启动。
#
# 配置唯一来源：项目根目录 .env（即 ai-assistant/.env）
#   - docker compose 插值：--env-file .env
#   - assistant 容器环境：env_file: .env
#   - 本脚本不覆盖你已写好的密钥/模型/embedding 等
#
# 用法:
#   ./scripts/deploy-local.sh              # 构建并启动 postgres + assistant
#   ./scripts/deploy-local.sh --reset      # 删卷重建（数据库清空后重新灌 seed）
#   ./scripts/deploy-local.sh --force-seed # 在已运行容器里强制重灌 seed
#   ./scripts/deploy-local.sh --down       # 停止并移除容器（保留数据卷）
#   ./scripts/deploy-local.sh --logs       # 跟随日志
#   ./scripts/deploy-local.sh --status     # 查看状态 + 产品数
#   ./scripts/deploy-local.sh --edge       # 同时启动 Caddy（80/443）
#   ./scripts/deploy-local.sh --no-build   # 不重新 build，直接 up
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# 配置文件：始终是仓库根下的 .env
ENV_FILE="${ENV_FILE:-$ROOT/.env}"

RESET=0
FORCE_SEED=0
DOWN=0
LOGS=0
STATUS=0
EDGE=0
NO_BUILD=0
WAIT_ATTEMPTS="${WAIT_ATTEMPTS:-120}"
WAIT_INTERVAL_SEC="${WAIT_INTERVAL_SEC:-2}"

usage() {
  sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --reset) RESET=1 ;;
    --force-seed) FORCE_SEED=1 ;;
    --down) DOWN=1 ;;
    --logs) LOGS=1 ;;
    --status) STATUS=1 ;;
    --edge) EDGE=1 ;;
    --no-build) NO_BUILD=1 ;;
    -h|--help) usage 0 ;;
    *)
      echo "Unknown option: $1" >&2
      usage 1
      ;;
  esac
  shift
done

log() { printf '\n==> %s\n' "$*"; }
fail() { echo "ERROR: $*" >&2; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || fail "缺少命令: $1"
}

# 从 .env 读单个 key（不 source，避免特殊字符炸掉 shell）。
read_env_key() {
  local key="$1"
  local file="$ENV_FILE"
  [[ -f "$file" ]] || { echo ""; return 0; }
  # 忽略注释行与空行；取最后一个赋值
  grep -E "^[[:space:]]*${key}=" "$file" \
    | grep -v '^[[:space:]]*#' \
    | tail -n1 \
    | cut -d= -f2- \
    | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" \
    || true
}

# 仅当 key 完全不存在时追加默认值；已有键（即使空）不改动。
ensure_env_key_if_missing() {
  local key="$1"
  local value="$2"
  if grep -Eq "^[[:space:]]*${key}=" "$ENV_FILE" 2>/dev/null; then
    return 0
  fi
  printf '\n%s=%s\n' "$key" "$value" >>"$ENV_FILE"
  echo "  .env 缺少 ${key}，已追加默认值（可按需改）"
}

require_env_key() {
  local key="$1"
  local value
  value="$(read_env_key "$key")"
  [[ -n "$value" ]] || fail ".env 缺少必需项 ${key}=...  （文件: ${ENV_FILE}）"
}

ensure_env() {
  log "配置来源: ${ENV_FILE}"

  if [[ ! -f "$ENV_FILE" ]]; then
    if [[ -f "$ROOT/.env.example" ]]; then
      cp "$ROOT/.env.example" "$ENV_FILE"
      echo "已从 .env.example 复制生成 ${ENV_FILE}"
      echo "请编辑其中的密钥后再重新执行本脚本。"
      fail "请先填写 .env 后重试"
    fi
    fail "找不到配置文件: ${ENV_FILE}（可参考 .env.example）"
  fi

  # Docker 本地栈最少需要的键；已有则绝不覆盖
  if ! grep -Eq '^[[:space:]]*POSTGRES_PASSWORD=' "$ENV_FILE"; then
    command -v openssl >/dev/null 2>&1 || fail "生成数据库密码需要 openssl"
    ensure_env_key_if_missing "POSTGRES_PASSWORD" "$(openssl rand -hex 24)"
  fi
  ensure_env_key_if_missing "WHATSAPP_VERIFY_TOKEN" "local-verify-token"
  ensure_env_key_if_missing "PORT" "3000"
  ensure_env_key_if_missing "FORCE_SEED" "0"

  require_env_key "POSTGRES_PASSWORD"
  require_env_key "WHATSAPP_VERIFY_TOKEN"

  local pg_pass port
  pg_pass="$(read_env_key POSTGRES_PASSWORD)"
  port="$(read_env_key PORT)"
  port="${port:-3000}"

  # 宿主机连库 URL：仅在 .env 未写 DATABASE_URL 时补一条（不覆盖已有）
  if ! grep -Eq "^[[:space:]]*DATABASE_URL=" "$ENV_FILE"; then
    printf 'DATABASE_URL=postgresql://ai_assistant:%s@127.0.0.1:25432/ai_assistant\n' "$pg_pass" >>"$ENV_FILE"
    echo "  .env 缺少 DATABASE_URL，已按 POSTGRES_PASSWORD 追加宿主机地址"
  fi

  mkdir -p "$ROOT/data"
  [[ -f "$ROOT/db/seed-data.sql" ]] || fail "缺少 db/seed-data.sql（测试数据）"

  echo "  POSTGRES_PASSWORD  : set"
  echo "  WHATSAPP_VERIFY_TOKEN: set"
  echo "  PORT               : ${port}"
  echo "  MODEL              : $(read_env_key MODEL || true)"
  echo "  EMBEDDING_MODEL    : $(read_env_key EMBEDDING_MODEL || true)"
  echo "  EMBEDDING_DIMENSION: $(read_env_key EMBEDDING_DIMENSION || true)"
  echo "  ADMIN_PASSWORD     : $([[ -n "$(read_env_key ADMIN_PASSWORD)" ]] && echo set || echo '(empty, admin off)')"
  if [[ "$(read_env_key EVOLUTION_ENABLED)" == "true" ]]; then
    require_env_key "EVOLUTION_API_KEY"
    require_env_key "EVOLUTION_INSTANCE"
    require_env_key "EVOLUTION_WEBHOOK_TOKEN"
    require_env_key "EVOLUTION_POSTGRES_PASSWORD"
    echo "  EVOLUTION          : enabled ($(read_env_key EVOLUTION_INSTANCE))"
  else
    echo "  EVOLUTION          : disabled"
  fi
}

# 所有 compose 调用都显式绑定项目 .env，避免读到别处的环境变量。
compose() {
  local args=(--env-file "$ENV_FILE" -f "$ROOT/docker-compose.yml")
  if [[ "$(read_env_key EVOLUTION_ENABLED)" == "true" ]]; then
    args+=(-f "$ROOT/docker-compose.evolution.yml")
  fi
  if [[ "$EDGE" -eq 1 ]]; then
    args+=(--profile edge)
  fi
  docker compose "${args[@]}" "$@"
}

service_container_id() {
  local service="$1"
  compose ps -q "$service" 2>/dev/null | head -n1
}

service_health() {
  local service="$1"
  local cid
  cid="$(service_container_id "$service")"
  if [[ -z "$cid" ]]; then
    echo "missing"
    return 0
  fi
  docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null \
    || echo "missing"
}

service_running() {
  local service="$1"
  local cid
  cid="$(service_container_id "$service")"
  [[ -n "$cid" ]] || return 1
  local status
  status="$(docker inspect --format '{{.State.Status}}' "$cid" 2>/dev/null || echo "")"
  [[ "$status" == "running" ]]
}

http_ok() {
  local url="$1"
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 3 "$url" >/dev/null 2>&1
    return $?
  fi
  if command -v node >/dev/null 2>&1; then
    node -e "fetch(process.argv[1]).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" "$url" >/dev/null 2>&1
    return $?
  fi
  return 1
}

wait_postgres() {
  local attempt=1
  log "等待 postgres healthy"
  while true; do
    local health
    health="$(service_health postgres)"
    if [[ "$health" == "healthy" ]]; then
      echo "postgres is healthy"
      return 0
    fi
    if [[ "$attempt" -ge "$WAIT_ATTEMPTS" ]]; then
      compose logs --tail=80 postgres || true
      fail "postgres 未就绪 (status=$health)"
    fi
    echo "  postgres status=$health  ($attempt/$WAIT_ATTEMPTS)"
    attempt=$((attempt + 1))
    sleep "$WAIT_INTERVAL_SEC"
  done
}

wait_assistant() {
  local attempt=1
  local port
  port="$(read_env_key PORT)"
  port="${port:-3000}"
  log "等待 assistant 就绪（healthcheck + /health，首次 seed 可能需数分钟）"
  while true; do
    local health
    health="$(service_health assistant)"

    if [[ "$health" == "healthy" ]] || { [[ "$health" == "starting" || "$health" == "running" ]] && http_ok "http://127.0.0.1:${port}/health"; }; then
      echo "assistant is ready (docker=$health)"
      return 0
    fi

    if [[ "$health" == "exited" || "$health" == "dead" || "$health" == "missing" ]]; then
      compose logs --tail=120 assistant || true
      fail "assistant 未在运行 (status=$health)"
    fi

    if [[ "$attempt" -ge "$WAIT_ATTEMPTS" ]]; then
      compose logs --tail=120 assistant || true
      fail "assistant 等待超时 (status=$health)。可执行: ./scripts/deploy-local.sh --logs"
    fi

    if (( attempt % 10 == 0 )); then
      echo "  ... 仍在等待 seed/启动，可另开终端: docker compose --env-file .env logs -f assistant"
    fi
    echo "  assistant status=$health  ($attempt/$WAIT_ATTEMPTS)"
    attempt=$((attempt + 1))
    sleep "$WAIT_INTERVAL_SEC"
  done
}

product_count() {
  if ! service_running postgres; then
    echo "?"
    return 0
  fi
  compose exec -T postgres \
    psql -U ai_assistant -d ai_assistant -v ON_ERROR_STOP=1 \
    -tAc "SELECT COUNT(*) FROM public.products;" 2>/dev/null \
    | tr -d '[:space:]' || echo "?"
}

print_summary() {
  local count port
  count="$(product_count)"
  port="$(read_env_key PORT)"
  port="${port:-3000}"
  cat <<EOF

----------------------------------------
Docker 本地栈已就绪
----------------------------------------
  配置文件 : ${ENV_FILE}
  App      : http://127.0.0.1:${port}
  Health   : http://127.0.0.1:${port}/health
  Admin    : http://127.0.0.1:${port}/admin
             密码 = .env 的 ADMIN_PASSWORD
  Postgres : 127.0.0.1:25432
             密码 = .env 的 POSTGRES_PASSWORD
  Products : ${count}  （db/seed-data.sql）
$([[ "$(read_env_key EVOLUTION_ENABLED)" == "true" ]] && printf '  Evolution : http://127.0.0.1:8080\n')

常用:
  ./scripts/deploy-local.sh --logs
  ./scripts/deploy-local.sh --status
  ./scripts/deploy-local.sh --force-seed
  ./scripts/deploy-local.sh --reset
  ./scripts/deploy-local.sh --down
----------------------------------------
EOF
}

do_down() {
  log "停止栈（保留 postgres 数据卷）"
  compose down --remove-orphans
}

do_logs() {
  compose logs -f --tail=100
}

do_status() {
  log "配置: ${ENV_FILE}"
  compose ps
  echo
  echo "products: $(product_count)"
  local port
  port="$(read_env_key PORT)"
  port="${port:-3000}"
  if http_ok "http://127.0.0.1:${port}/health"; then
    echo "health: OK  http://127.0.0.1:${port}/health"
  else
    echo "health: not ready"
  fi
}

do_force_seed() {
  service_running assistant || fail "assistant 未运行，请先: ./scripts/deploy-local.sh"
  service_running postgres || fail "postgres 未运行"

  local pg_pass
  pg_pass="$(read_env_key POSTGRES_PASSWORD)"

  log "在 assistant 容器内强制重灌 db/seed-data.sql（读自容器内 DATABASE_URL）"
  # FORCE_SEED 仅本次 exec 注入，不改写 .env
  compose exec -T \
    -e FORCE_SEED=1 \
    -e DATABASE_URL="postgresql://ai_assistant:${pg_pass}@postgres:5432/ai_assistant" \
    assistant \
    npx tsx scripts/load-seed.ts

  print_summary
}

do_deploy() {
  require_cmd docker
  docker compose version >/dev/null 2>&1 || fail "需要 Docker Compose v2 插件 (docker compose)"
  ensure_env

  if [[ "$RESET" -eq 1 ]]; then
    log "Reset: 停止栈并删除数据卷（数据库将清空）"
    compose down -v --remove-orphans
  fi

  log "使用 ${ENV_FILE} 启动 postgres + assistant"
  local up_args=(up -d)
  if [[ "$NO_BUILD" -eq 0 ]]; then
    up_args+=(--build)
  fi
  if [[ "$(read_env_key EVOLUTION_ENABLED)" == "true" ]]; then
    compose "${up_args[@]}" postgres evolution-postgres evolution-redis evolution assistant
  else
    compose "${up_args[@]}" postgres assistant
  fi

  if [[ "$EDGE" -eq 1 ]]; then
    log "启动 Caddy（profile=edge）"
    compose up -d caddy
  fi

  wait_postgres
  wait_assistant

  if [[ "$FORCE_SEED" -eq 1 && "$RESET" -eq 0 ]]; then
    local count
    count="$(product_count)"
    if [[ "$count" =~ ^[0-9]+$ ]] && (( count > 0 )); then
      log "检测到已有 ${count} 个产品，执行强制重灌"
      do_force_seed
      return 0
    fi
  fi

  print_summary
}

main() {
  if [[ "$DOWN" -eq 1 ]]; then
    require_cmd docker
    ensure_env
    do_down
    return 0
  fi
  if [[ "$LOGS" -eq 1 ]]; then
    require_cmd docker
    ensure_env
    do_logs
    return 0
  fi
  if [[ "$STATUS" -eq 1 ]]; then
    require_cmd docker
    ensure_env
    do_status
    return 0
  fi
  if [[ "$FORCE_SEED" -eq 1 && "$RESET" -eq 0 ]]; then
    require_cmd docker
    ensure_env
    if service_running assistant; then
      do_force_seed
      return 0
    fi
  fi
  do_deploy
}

main
