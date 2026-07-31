#!/bin/sh
# Docker 容器入口：等 Postgres → migration + 导入 db/seed-data.sql → 启动应用
set -e

if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is required"
  exit 1
fi

echo "==> Waiting for PostgreSQL..."
attempt=1
max_attempts="${DB_WAIT_ATTEMPTS:-90}"
until node --input-type=module -e '
  import { Pool } from "pg";

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 3000,
  });

  try {
    const url = new URL(process.env.DATABASE_URL);
    console.log(`checking ${url.hostname}:${url.port || 5432}${url.pathname}`);
    await pool.query("SELECT 1");
    console.log("db ready");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
'
do
  if [ "$attempt" -ge "$max_attempts" ]; then
    echo "PostgreSQL did not become ready after $max_attempts attempts"
    exit 1
  fi
  attempt=$((attempt + 1))
  echo "  retrying in 2s... ($attempt/$max_attempts)"
  sleep 2
done

# Default: 空库才导入 seed；FORCE_SEED=1 时清空业务表后重灌
echo "==> Migrations + seed (FORCE_SEED=${FORCE_SEED:-0})..."
echo "    source: db/seed-data.sql"
npx tsx scripts/load-seed.ts

echo "==> Starting assistant on 0.0.0.0:${PORT:-3000}"
exec npx tsx src/index.ts
