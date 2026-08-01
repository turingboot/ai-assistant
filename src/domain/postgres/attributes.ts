import type { SqlClient } from "../../db/database.js";
import type { AttributeDef, AttributeRole } from "../attributes.js";

export type { AttributeDef, AttributeRole, AttributeToken } from "../attributes.js";
export { attributeTokens, productTokens, tokensSatisfied } from "../attributes.js";

interface AttributeDefRow {
  key: string;
  label: string;
  value_kind: AttributeDef["valueKind"];
  pattern: string | null;
  enum_values: string[] | null;
  roles: string[];
  priority: number;
}

const toAttributeDef = (row: AttributeDefRow): AttributeDef => ({
  key: row.key,
  label: row.label,
  valueKind: row.value_kind,
  pattern: row.pattern,
  enumValues: row.enum_values,
  roles: row.roles as AttributeRole[],
  priority: Number(row.priority),
});

const SELECT_COLUMNS = "key, label, value_kind, pattern, enum_values, roles, priority";

/**
 * 每次调用都查库,进程内不缓存 —— 与产品和价格一致(FR4:后台改完即时生效)。
 * 这是一张只有个位数行的配置表,查询代价可以忽略。
 */
export async function listAttributeDefs(db: SqlClient, role?: AttributeRole): Promise<AttributeDef[]> {
  const rows = role
    ? (await db.query<AttributeDefRow>(
      `SELECT ${SELECT_COLUMNS} FROM attribute_defs WHERE $1 = ANY(roles) ORDER BY priority, key`,
      [role],
    )).rows
    : (await db.query<AttributeDefRow>(
      `SELECT ${SELECT_COLUMNS} FROM attribute_defs ORDER BY priority, key`,
    )).rows;
  return rows.map(toAttributeDef);
}

export async function upsertAttributeDef(
  db: SqlClient,
  input: {
    key: string;
    label: string;
    valueKind: AttributeDef["valueKind"];
    pattern?: string | null;
    enumValues?: string[] | null;
    roles: readonly AttributeRole[];
    priority?: number;
  },
): Promise<void> {
  const now = Date.now();
  await db.query(
    `INSERT INTO attribute_defs (key, label, value_kind, pattern, enum_values, roles, priority, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
     ON CONFLICT (key) DO UPDATE SET
       label = EXCLUDED.label,
       value_kind = EXCLUDED.value_kind,
       pattern = EXCLUDED.pattern,
       enum_values = EXCLUDED.enum_values,
       roles = EXCLUDED.roles,
       priority = EXCLUDED.priority,
       updated_at = EXCLUDED.updated_at`,
    [
      input.key,
      input.label,
      input.valueKind,
      input.pattern ?? null,
      input.enumValues ?? null,
      [...input.roles],
      input.priority ?? 100,
      now,
    ],
  );
}

export async function deleteAttributeDef(db: SqlClient, key: string): Promise<void> {
  await db.query("DELETE FROM attribute_defs WHERE key = $1", [key]);
}
