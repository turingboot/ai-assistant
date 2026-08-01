import type { SqlClient } from "../../db/database.js";

export interface DocumentTemplateField {
  key: string;
  label: string;
  required?: boolean;
  /** 该字段的事实归属于商品的哪个切面(维度键),例如 ['batch'] 或 ['size'] */
  scopeDims?: string[];
}

export interface DocumentTemplate {
  key: string;
  label: string;
  matchHints: string[];
  /** 'builtin:coa' | 'builtin:catalog' | 'builtin:none' | 'llm' */
  extractor: string;
  factTypes: string[];
  fields: DocumentTemplateField[];
}

interface TemplateRow {
  key: string;
  label: string;
  match_hints: string[];
  extractor: string;
  fact_types: string[];
  fields: DocumentTemplateField[] | null;
}

const toTemplate = (row: TemplateRow): DocumentTemplate => ({
  key: row.key,
  label: row.label,
  matchHints: row.match_hints ?? [],
  extractor: row.extractor,
  factTypes: row.fact_types ?? [],
  fields: row.fields ?? [],
});

export async function listDocumentTemplates(db: SqlClient): Promise<DocumentTemplate[]> {
  const rows = (await db.query<TemplateRow>(
    "SELECT key, label, match_hints, extractor, fact_types, fields FROM document_templates ORDER BY key",
  )).rows;
  return rows.map(toTemplate);
}

/**
 * 所有已配置模板会产出的事实类别去重。
 *
 * `lookup_verified_fact` 的 `kind` 参数枚举由它生成 —— 与 `load_skill` 的做法
 * 一致:让模型只能传出确实存在的取值,而不是猜一个再浪费一轮。
 */
export async function listFactTypes(db: SqlClient): Promise<string[]> {
  const rows = (await db.query<{ fact_type: string }>(
    "SELECT DISTINCT unnest(fact_types) AS fact_type FROM document_templates ORDER BY 1",
  )).rows;
  return rows.map((row) => row.fact_type);
}

export async function upsertDocumentTemplate(
  db: SqlClient,
  input: {
    key: string;
    label: string;
    matchHints?: readonly string[];
    extractor: string;
    factTypes?: readonly string[];
    fields?: readonly DocumentTemplateField[];
  },
): Promise<void> {
  const now = Date.now();
  await db.query(
    `INSERT INTO document_templates (key, label, match_hints, extractor, fact_types, fields, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
     ON CONFLICT (key) DO UPDATE SET
       label = EXCLUDED.label, match_hints = EXCLUDED.match_hints, extractor = EXCLUDED.extractor,
       fact_types = EXCLUDED.fact_types, fields = EXCLUDED.fields, updated_at = EXCLUDED.updated_at`,
    [
      input.key,
      input.label,
      [...(input.matchHints ?? [])],
      input.extractor,
      [...(input.factTypes ?? [])],
      JSON.stringify(input.fields ?? []),
      now,
    ],
  );
}
