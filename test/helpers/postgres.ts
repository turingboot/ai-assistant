import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import "dotenv/config";
import { Pool, type QueryResultRow } from "pg";
import type { Database, SqlClient } from "../../src/db/database.js";

class ScopedPostgresDatabase implements Database {
  constructor(private readonly pool: Pool) {}

  query<Result extends QueryResultRow = QueryResultRow>(text: string, values?: readonly unknown[]) {
    return this.pool.query<Result>(text, values as unknown[] | undefined);
  }

  async withTransaction<T>(operation: (client: SqlClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export interface PostgresTestDatabase {
  db: Database;
  dispose(): Promise<void>;
}

/** A private schema per test file prevents cross-file state leakage in parallel Vitest runs. */
export async function createPostgresTestDatabase(): Promise<PostgresTestDatabase> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required to run PostgreSQL tests");
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  const admin = new ScopedPostgresDatabase(new Pool({ connectionString }));
  try {
    await admin.withTransaction(async (client) => {
      // Extensions are database-wide. Install once before parallel migrations
      // can register vector in a private schema that another worker will drop.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-assistant:test:pgvector'))");
      await client.query("CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public");
      await client.query(`CREATE SCHEMA "${schema}"`);
    });
  } catch (error) {
    await admin.close();
    throw error;
  }

  const pool = new Pool({
    connectionString,
    options: `-c search_path=${schema},public`,
  });
  const db = new ScopedPostgresDatabase(pool);
  try {
    // Read the directory rather than a hardcoded list: a new migration must
    // reach the tests without anyone remembering to add it here.
    const migrations = (await readdir(resolve("db", "migrations")))
      .filter((file) => /^\d+_.+\.sql$/u.test(file))
      .sort();
    for (const filename of migrations) {
      await db.query(await readFile(resolve("db", "migrations", filename), "utf8"));
    }
  } catch (error) {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.close();
    throw error;
  }

  return {
    db,
    async dispose(): Promise<void> {
      await db.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
    },
  };
}
