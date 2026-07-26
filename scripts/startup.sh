#!/bin/sh
set -e

DB_FILE="${DB_PATH:-/app/data/app.sqlite}"
SEED_DB="/app/seed.sqlite"
VERSION_FILE="/app/data/.seed_version"

if [ -f "$SEED_DB" ]; then
  NEW_VERSION=$(cat /app/seed.version)
  OLD_VERSION=""
  if [ -f "$VERSION_FILE" ]; then
    OLD_VERSION=$(cat "$VERSION_FILE")
  fi

  if [ ! -f "$DB_FILE" ]; then
    echo "[startup] No database — initializing from seed..."
    cp "$SEED_DB" "$DB_FILE"
    echo "$NEW_VERSION" > "$VERSION_FILE"
  elif [ "$NEW_VERSION" != "$OLD_VERSION" ]; then
    echo "[startup] Seed updated — replacing database..."
    cp "$SEED_DB" "$DB_FILE"
    echo "$NEW_VERSION" > "$VERSION_FILE"
  else
    echo "[startup] Database up to date."
  fi
fi

exec npx tsx src/index.ts
