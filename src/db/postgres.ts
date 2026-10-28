import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool, type PoolClient } from "pg";
import type { SqlClient, Database } from "./database.js";

export type { PoolClient, SqlClient, Database };

export interface PostgresDatabase extends Database {}

class PgDatabase implements PostgresDatabase {
  constructor(private readonly pool: Pool) {}

  query(text: string, values?: readonly unknown[]) {
    return this.pool.query(text, values as unknown[] | undefined);
  }

  async close(): Promise<void> {
    await this.pool.end();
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
}

interface MigrationRow {
  filename: string;
}

/** Apply each numbered SQL migration exactly once. PostgreSQL rolls back DDL on failure. */
export async function applyPostgresMigrations(client: SqlClient & { withTransaction?<T>(op: (c: SqlClient) => Promise<T>): Promise<T> }, migrationsDir = resolve(process.env.APP_RESOURCE_DIR || ".", "db", "migrations")): Promise<void> {
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    filename text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const files = (await readdir(migrationsDir)).filter((file) => /^\d+_.+\.sql$/u.test(file)).sort();
  for (const filename of files) {
    const sql = await readFile(resolve(migrationsDir, filename), "utf8");
    const migrate = async (transaction: SqlClient): Promise<void> => {
      await transaction.query("SELECT pg_advisory_xact_lock(854491300)");
      const existing = await transaction.query<MigrationRow>("SELECT filename FROM schema_migrations WHERE filename = $1", [filename]);
      if (existing.rows.length > 0) return;
      await transaction.query(sql);
      await transaction.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [filename]);
    };
    try {
      if (client.withTransaction) {
        await client.withTransaction(migrate);
      } else {
        await client.query("BEGIN");
        try {
          await migrate(client);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw error;
        }
      }
    } catch (error) {
      throw new Error(`PostgreSQL migration ${filename} failed`, { cause: error });
    }
  }
}

export async function createPostgresDb(connectionString: string): Promise<PostgresDatabase> {
  const pool = new Pool({ connectionString });
  const db = new PgDatabase(pool);
  try {
    await db.query("SELECT 1");
    await applyPostgresMigrations(db);
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}
