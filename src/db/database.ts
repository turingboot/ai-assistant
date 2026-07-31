import type { QueryResult, QueryResultRow } from "pg";


/**
 * Minimal async query interface shared by every database backend.
 * PG's Pool and PoolClient both satisfy this.
 */
export interface SqlClient {
  query<Result extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<Result>>;
}

/**
 * Top-level database handle.
 * Owns the connection lifecycle and provides transactional scoping.
 */
export interface Database extends SqlClient {
  close(): Promise<void>;
  withTransaction<T>(operation: (client: SqlClient) => Promise<T>): Promise<T>;
}

/**
 * Transitional compile-time shape for deprecated synchronous repositories.
 * The production application never constructs this type; all runtime storage
 * uses the asynchronous PostgreSQL interface above.
 */
export type LegacySynchronousDatabase = any;
