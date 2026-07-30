#!/bin/sh
set -e

# Wait for PostgreSQL to be ready
echo "Waiting for PostgreSQL..."
until node --input-type=module -e "
  import { Pool } from 'pg';
  const p = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 3000 });
  try { await p.query('SELECT 1'); console.log('db ready'); process.exit(0) } catch { process.exit(1) }
" 2>/dev/null; do
  echo "  retrying in 2s..."
  sleep 2
done

# Apply migrations + load seed data (both idempotent — skip if data exists)
npx tsx scripts/load-seed.ts

exec npx tsx src/index.ts
