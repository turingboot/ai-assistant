/**
 * 产品批量导入(SPEC FR5.2–5.4)。
 *
 * 表格结构:一行 = 一个价格档位。同一产品编码的多行合并成该产品的档位表。
 * 这样运营用一张表就能同时维护产品资料与阶梯价,不用维护两张表的关联。
 *
 * 幂等:按产品编码 upsert,价格规则整组替换。同一文件导多少次结果都一样。
 */
import * as XLSX from "xlsx";
import type { Database, SqlClient } from "../db/database.js";
import { upsertProduct } from "../domain/postgres/products.js";
import { listAttributeDefs, type AttributeDef } from "../domain/postgres/attributes.js";
import type { PriceRule } from "../domain/quote.js";

/** 表头别名:容忍中英文与常见叫法,降低运营填表门槛 */
const COLUMN_ALIASES: Record<string, string[]> = {
  code: ["产品编码", "编码", "货号", "SKU", "code", "product_code"],
  name: ["产品名称", "名称", "品名", "name", "product_name"],
  description: ["描述", "产品描述", "说明", "description"],
  spec: ["规格", "参数", "spec"],
  imageUrl: ["图片链接", "图片", "图片地址", "image", "image_url"],
  minQty: ["数量下限", "起始数量", "最小数量", "min_qty"],
  maxQty: ["数量上限", "结束数量", "最大数量", "max_qty"],
  unitPrice: ["单价", "价格", "unit_price", "price"],
  currency: ["币种", "货币", "currency"],
  moq: ["起订量", "最小起订量", "MOQ", "moq"],
};

export interface ImportRow {
  /** 与 Excel 中显示的行号一致(表头是第 1 行) */
  rowNumber: number;
  raw: Record<string, unknown>;
}

export interface ImportError {
  rowNumber: number;
  message: string;
}

export interface ImportReport {
  filename: string;
  totalRows: number;
  okRows: number;
  failedRows: number;
  errors: ImportError[];
}

function normalizeKey(key: string): string {
  const trimmed = String(key).trim();
  for (const [canonical, aliases] of Object.entries(COLUMN_ALIASES)) {
    if (aliases.some((a) => a.toLowerCase() === trimmed.toLowerCase())) return canonical;
  }
  return trimmed;
}

export function parseWorkbook(buffer: Buffer, filename: string): ImportRow[] {
  const book = XLSX.read(buffer, { type: "buffer", raw: false });
  const sheetName = book.SheetNames[0];
  if (!sheetName) return [];
  const sheet = book.Sheets[sheetName];
  if (!sheet) return [];

  const records = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: "" });
  return records.map((record, index) => {
    const raw: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      raw[normalizeKey(key)] = value;
    }
    // +2:表头占第 1 行,数据从第 2 行开始
    return { rowNumber: index + 2, raw };
  });
}

function str(value: unknown): string {
  return value === null || value === undefined ? "" : String(value).trim();
}

/** 空 → undefined;非数字 → null(用于区分「没填」和「填错了」) */
function num(value: unknown): number | null | undefined {
  const s = str(value);
  if (s === "") return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** 元 → 分。用字符串路径避免 12.34 * 100 = 1233.9999 的浮点问题 */
function yuanToMinor(value: number): number {
  return Math.round(value * 100);
}

interface ParsedRow {
  rowNumber: number;
  code: string;
  name: string;
  description: string | null;
  spec: string | null;
  imageUrl: string | null;
  attrs: Record<string, string>;
  rule: PriceRule | null;
}

/**
 * 表头 → 维度键。商家在 attribute_defs 里配了「尺码」,表里那一列就自动入
 * `attrs.size`,不需要再改导入代码。键与显示名都认,大小写不敏感。
 */
function attributeHeaderMap(defs: readonly AttributeDef[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const def of defs) {
    map.set(def.key.toLowerCase(), def.key);
    map.set(def.label.trim().toLowerCase(), def.key);
  }
  return map;
}

function parseRow(
  row: ImportRow,
  attributeHeaders: Map<string, string> = new Map(),
): { ok: true; value: ParsedRow } | { ok: false; message: string } {
  const { raw } = row;
  const code = str(raw.code);
  const name = str(raw.name);
  if (!code) return { ok: false, message: "产品编码不能为空" };
  if (!name) return { ok: false, message: "产品名称不能为空" };

  const minQty = num(raw.minQty);
  const maxQty = num(raw.maxQty);
  const unitPrice = num(raw.unitPrice);
  const moq = num(raw.moq);

  // 整行没有价格信息 → 只建产品档案,不建价格规则
  const hasPricing = minQty !== undefined || unitPrice !== undefined;

  let rule: PriceRule | null = null;
  if (hasPricing) {
    if (unitPrice === undefined) return { ok: false, message: "填了数量档位就必须填单价" };
    if (unitPrice === null) return { ok: false, message: `单价「${str(raw.unitPrice)}」不是有效数字` };
    if (unitPrice < 0) return { ok: false, message: "单价不能为负数" };
    if (minQty === undefined) return { ok: false, message: "填了单价就必须填数量下限" };
    if (minQty === null || !Number.isInteger(minQty) || minQty <= 0) {
      return { ok: false, message: `数量下限「${str(raw.minQty)}」必须是正整数` };
    }
    if (maxQty === null) return { ok: false, message: `数量上限「${str(raw.maxQty)}」不是有效数字` };
    if (maxQty !== undefined && (!Number.isInteger(maxQty) || maxQty <= 0)) {
      return { ok: false, message: `数量上限「${str(raw.maxQty)}」必须是正整数或留空表示不封顶` };
    }
    if (maxQty !== undefined && maxQty < minQty) {
      return { ok: false, message: `数量上界 ${maxQty} 小于下界 ${minQty}` };
    }
    if (moq === null) return { ok: false, message: `起订量「${str(raw.moq)}」不是有效数字` };
    if (moq !== undefined && (!Number.isInteger(moq) || moq <= 0)) {
      return { ok: false, message: `起订量「${str(raw.moq)}」必须是正整数或留空` };
    }

    rule = {
      minQty,
      maxQty: maxQty ?? null,
      unitPriceMinor: yuanToMinor(unitPrice),
      currency: str(raw.currency) || "CNY",
      moq: moq ?? null,
    };
  }

  const attrs: Record<string, string> = {};
  for (const [header, value] of Object.entries(raw)) {
    const dimension = attributeHeaders.get(header.trim().toLowerCase());
    if (!dimension) continue;
    const text = str(value);
    if (text) attrs[dimension] = text;
  }

  return {
    ok: true,
    value: {
      rowNumber: row.rowNumber,
      code,
      name,
      description: str(raw.description) || null,
      spec: str(raw.spec) || null,
      imageUrl: str(raw.imageUrl) || null,
      attrs,
      rule,
    },
  };
}

export async function importProductRows(db: Database, rows: ImportRow[], filename: string): Promise<ImportReport> {
  const errors: ImportError[] = [];
  // 按产品编码分组:同编码的多行是同一产品的多个价格档位
  const grouped = new Map<string, ParsedRow[]>();

  const attributeHeaders = attributeHeaderMap(await listAttributeDefs(db, "spec"));

  for (const row of rows) {
    const parsed = parseRow(row, attributeHeaders);
    if (!parsed.ok) {
      errors.push({ rowNumber: row.rowNumber, message: parsed.message });
      continue;
    }
    const list = grouped.get(parsed.value.code) ?? [];
    list.push(parsed.value);
    grouped.set(parsed.value.code, list);
  }

  let okRows = 0;
  for (const [code, group] of grouped) {
    const first = group[0]!;
    const result = await upsertProduct(db, {
      code,
      name: first.name,
      description: first.description,
      spec: first.spec,
      imageUrl: first.imageUrl,
      attrs: first.attrs,
      priceRules: group.map((g) => g.rule).filter((r): r is PriceRule => r !== null),
    });

    if (result.ok) {
      okRows += group.length;
    } else {
      // 产品级失败(如档位重叠):把原因挂到该产品的每一行上,方便运营定位
      for (const row of group) {
        errors.push({ rowNumber: row.rowNumber, message: result.errors.join(";") });
      }
    }
  }

  errors.sort((a, b) => a.rowNumber - b.rowNumber);
  const report: ImportReport = {
    filename,
    totalRows: rows.length,
    okRows,
    failedRows: errors.length,
    errors,
  };

  await db.query(
    `INSERT INTO import_logs (filename, total_rows, ok_rows, failed_rows, errors_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [filename, report.totalRows, report.okRows, report.failedRows, JSON.stringify(errors), Date.now()],
  );

  return report;
}
