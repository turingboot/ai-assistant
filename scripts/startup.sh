#!/bin/sh
# Render 部署入口：首次启动时从种子 DB 初始化，后续重启保留数据
set -e

DB_FILE="${DB_PATH:-/app/data/app.sqlite}"
SEED_DB="/app/seed.sqlite"

if [ ! -f "$DB_FILE" ]; then
  if [ -f "$SEED_DB" ]; then
    echo "Initializing database from seed..."
    cp "$SEED_DB" "$DB_FILE"
  fi
fi

exec npx tsx src/index.ts
