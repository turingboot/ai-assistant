#!/bin/sh
set -e

if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is required"
  exit 1
fi

echo "Waiting for PostgreSQL..."
attempt=1
max_attempts="${DB_WAIT_ATTEMPTS:-60}"
until node --input-type=module -e '
  import { Pool } from "pg";

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 3000,
  });

  try {
    const url = new URL(process.env.DATABASE_URL);
    console.log(`checking ${url.hostname}:${url.port || 5432}/${url.pathname.slice(1)}`);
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

# Apply migrations + load seed data (idempotent; skipped if product data exists).
npx tsx scripts/load-seed.ts

exec npx tsx src/index.ts
