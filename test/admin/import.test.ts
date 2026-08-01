/**
 * T9:批量导入(SPEC FR5.2–5.4 / AC10)。
 *
 * 三条验收要求:
 *  - xlsx 与 csv 都能导入
 *  - 每次导入产出报告:成功条数 + 失败行号及原因
 *  - 重复导入幂等:按产品编码更新已有记录,不产生脏重复
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database, SqlClient } from "../../src/db/database.js";
import { listProducts, getPriceRules, getProductByCode } from "../../src/domain/postgres/products.js";
import { upsertAttributeDef } from "../../src/domain/postgres/attributes.js";
import { importProductRows, parseWorkbook } from "../../src/admin/import.js";

let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase(); db = fixture.db; dispose = fixture.dispose;
});
afterEach(async () => { await dispose(); });

/** 一行 = 一个价格档位;同一产品编码的多行合并成该产品的档位表 */
const header = [
  "产品编码",
  "产品名称",
  "描述",
  "规格",
  "图片链接",
  "数量下限",
  "数量上限",
  "单价",
  "币种",
  "起订量",
];

function toXlsx(rows: unknown[][], columns: string[] = header): Buffer {
  const sheet = XLSX.utils.aoa_to_sheet([columns, ...rows]);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, "products");
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

function toCsv(rows: unknown[][]): Buffer {
  const lines = [header, ...rows].map((r) => r.map((c) => (c === null ? "" : String(c))).join(","));
  return Buffer.from(lines.join("\n"), "utf8");
}

const validRows = [
  ["SKU-001", "陶瓷马克杯", "白色亚光釉", "350ml", "https://x/1.jpg", 1, 99, 12.0, "CNY", 10],
  ["SKU-001", "陶瓷马克杯", "白色亚光釉", "350ml", "https://x/1.jpg", 100, "", 9.0, "CNY", 10],
  ["SKU-002", "保温杯", "双层真空", "500ml", "", 1, "", 35.0, "CNY", 1],
];

describe("parseWorkbook — 格式支持(FR5.2)", () => {
  it("解析 xlsx", async () => {
    expect(parseWorkbook(toXlsx(validRows), "products.xlsx")).toHaveLength(3);
  });

  it("解析 csv", async () => {
    expect(parseWorkbook(toCsv(validRows), "products.csv")).toHaveLength(3);
  });

  it("行号从表头之后算起(第 1 个数据行 = 第 2 行,与 Excel 显示一致)", async () => {
    const rows = parseWorkbook(toXlsx(validRows), "p.xlsx");
    expect(rows[0]!.rowNumber).toBe(2);
    expect(rows[2]!.rowNumber).toBe(4);
  });

  it("空文件返回空数组", async () => {
    expect(parseWorkbook(toXlsx([]), "p.xlsx")).toEqual([]);
  });
});

describe("importProductRows — 正常导入", () => {
  it("同编码的多行合并成一个产品的多个价格档位", async () => {
    const report = await importProductRows(db, parseWorkbook(toXlsx(validRows), "p.xlsx"), "p.xlsx");

    expect(report.okRows).toBe(3);
    expect(report.failedRows).toBe(0);
    expect(await listProducts(db)).toHaveLength(2);

    const mug = (await getProductByCode(db, "SKU-001"))!;
    expect(await getPriceRows(db, mug.id)).toEqual([
      { minQty: 1, maxQty: 99, unitPriceMinor: 1200 },
      { minQty: 100, maxQty: null, unitPriceMinor: 900 },
    ]);
  });

  it("单价按「元」录入,存储为整数分(避免浮点误差)", async () => {
    const report = await importProductRows(
      db,
      parseWorkbook(toXlsx([["SKU-P", "测试", "", "", "", 1, "", 0.07, "CNY", ""]]), "p.xlsx"),
      "p.xlsx",
    );
    expect(report.okRows).toBe(1);
    const rules = await getPriceRules(db, (await getProductByCode(db, "SKU-P"))!.id);
    expect(rules[0]!.unitPriceMinor).toBe(7);
  });

  it("数量上限留空表示不封顶", async () => {
    await importProductRows(db, parseWorkbook(toXlsx(validRows), "p.xlsx"), "p.xlsx");
    const rules = await getPriceRules(db, (await getProductByCode(db, "SKU-002"))!.id);
    expect(rules[0]!.maxQty).toBeNull();
  });
});

describe("importProductRows — 逐行报错(FR5.3 / AC10)", () => {
  it("报告含失败行号与可读原因", async () => {
    const rows = [
      ...validRows,
      ["", "缺编码", "", "", "", 1, "", 10, "CNY", ""],
      ["SKU-003", "", "", "", "", 1, "", 10, "CNY", ""],
      ["SKU-004", "单价非数字", "", "", "", 1, "", "abc", "CNY", ""],
      ["SKU-005", "下限非法", "", "", "", 0, "", 10, "CNY", ""],
      ["SKU-006", "上下界倒置", "", "", "", 100, 10, 10, "CNY", ""],
    ];
    const report = await importProductRows(db, parseWorkbook(toXlsx(rows), "p.xlsx"), "p.xlsx");

    expect(report.okRows).toBe(3);
    expect(report.failedRows).toBe(5);
    expect(report.errors.map((e) => e.rowNumber)).toEqual([5, 6, 7, 8, 9]);
    expect(report.errors[0]!.message).toMatch(/编码/);
    expect(report.errors[1]!.message).toMatch(/名称/);
    expect(report.errors[2]!.message).toMatch(/单价/);
    expect(report.errors[3]!.message).toMatch(/下限/);
    expect(report.errors[4]!.message).toMatch(/上界|上限/);
  });

  it("同一产品的档位重叠时,该产品整体失败但不影响其他产品", async () => {
    const rows = [
      ["SKU-OK", "正常品", "", "", "", 1, "", 10, "CNY", ""],
      ["SKU-BAD", "重叠品", "", "", "", 1, 100, 10, "CNY", ""],
      ["SKU-BAD", "重叠品", "", "", "", 50, 200, 8, "CNY", ""],
    ];
    const report = await importProductRows(db, parseWorkbook(toXlsx(rows), "p.xlsx"), "p.xlsx");

    expect(await getProductByCode(db, "SKU-OK")).toBeDefined();
    expect(await getProductByCode(db, "SKU-BAD")).toBeUndefined();
    expect(report.errors.some((e) => /重叠/.test(e.message))).toBe(true);
  });

  it("失败的行不写入任何数据(不留半截)", async () => {
    const rows = [["SKU-X", "", "", "", "", 1, "", 10, "CNY", ""]];
    await importProductRows(db, parseWorkbook(toXlsx(rows), "p.xlsx"), "p.xlsx");
    expect(await listProducts(db)).toEqual([]);
  });

  it("100 行导入(AC10 规模):95 成功 5 失败,行号准确", async () => {
    const rows: unknown[][] = [];
    for (let i = 1; i <= 100; i++) {
      const bad = [10, 30, 50, 70, 90].includes(i);
      rows.push([
        `BULK-${String(i).padStart(3, "0")}`,
        bad ? "" : `批量商品 ${i}`, // 缺名称 = 失败行
        "",
        "",
        "",
        1,
        "",
        10 + i,
        "CNY",
        "",
      ]);
    }
    const report = await importProductRows(db, parseWorkbook(toXlsx(rows), "bulk.xlsx"), "bulk.xlsx");

    expect(report.totalRows).toBe(100);
    expect(report.okRows).toBe(95);
    expect(report.failedRows).toBe(5);
    // 第 i 个数据行对应表格第 i+1 行
    expect(report.errors.map((e) => e.rowNumber)).toEqual([11, 31, 51, 71, 91]);
    expect(await listProducts(db)).toHaveLength(95);
  });
});

describe("importProductRows — 幂等(FR5.4 / AC10)", () => {
  it("同一文件重复导入,产品数与规则数不变", async () => {
    const rows = parseWorkbook(toXlsx(validRows), "p.xlsx");
    const first = await importProductRows(db, rows, "p.xlsx");
    const second = await importProductRows(db, parseWorkbook(toXlsx(validRows), "p.xlsx"), "p.xlsx");

    expect(second.okRows).toBe(first.okRows);
    expect(await listProducts(db)).toHaveLength(2);
    expect(await getPriceRules(db, (await getProductByCode(db, "SKU-001"))!.id)).toHaveLength(2);
  });

  it("改动某格后重新导入是就地更新,不新增记录", async () => {
    await importProductRows(db, parseWorkbook(toXlsx(validRows), "p.xlsx"), "p.xlsx");

    const edited = validRows.map((r) => [...r]);
    edited[0]![1] = "陶瓷马克杯(改版)";
    edited[0]![7] = 11.5;
    await importProductRows(db, parseWorkbook(toXlsx(edited), "p.xlsx"), "p.xlsx");

    expect(await listProducts(db)).toHaveLength(2);
    expect((await getProductByCode(db, "SKU-001"))!.name).toBe("陶瓷马克杯(改版)");
    expect((await getPriceRules(db, (await getProductByCode(db, "SKU-001"))!.id))[0]!.unitPriceMinor).toBe(1150);
  });

  it("重新导入时删掉的档位不残留", async () => {
    await importProductRows(db, parseWorkbook(toXlsx(validRows), "p.xlsx"), "p.xlsx");
    const fewer = [validRows[0]!, validRows[2]!];
    await importProductRows(db, parseWorkbook(toXlsx(fewer), "p.xlsx"), "p.xlsx");

    expect(await getPriceRules(db, (await getProductByCode(db, "SKU-001"))!.id)).toHaveLength(1);
  });
});

describe("importProductRows — 报告落库", () => {
  it("每次导入写一条 import_logs 记录", async () => {
    await importProductRows(db, parseWorkbook(toXlsx(validRows), "p.xlsx"), "p.xlsx");
    const logs = (await db.query("SELECT filename, total_rows, ok_rows, failed_rows FROM import_logs")).rows;
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ filename: "p.xlsx", total_rows: 3, ok_rows: 3, failed_rows: 0 });
  });
});

async function getPriceRows(db: SqlClient, productId: number) {
  return (await getPriceRules(db, productId)).map((r) => ({
    minQty: r.minQty,
    maxQty: r.maxQty,
    unitPriceMinor: r.unitPriceMinor,
  }));
}

/**
 * 商家在 attribute_defs 里配了维度之后,表里同名的列应当自动进 attrs ——
 * 换品类时不需要再改一次导入代码,这是「只改配置」的一部分。
 */
describe("按已配置维度映射属性列", () => {
  it("表头命中维度显示名时写入 attrs,未配置的列照旧忽略", async () => {
    await upsertAttributeDef(db, {
      key: "size", label: "尺码", valueKind: "enum",
      enumValues: ["S", "M", "L"], roles: ["spec"], priority: 10,
    });

    const columns = ["产品编码", "产品名称", "尺码", "数量下限", "单价", "币种", "无关列"];
    const rows = [
      ["TS-L", "纯棉T恤", "L", 1, 39.0, "CNY", "随便填"],
      ["TS-S", "纯棉T恤", "S", 1, 39.0, "CNY", "随便填"],
    ];

    const report = await importProductRows(db, parseWorkbook(toXlsx(rows, columns), "t.xlsx"), "t.xlsx");
    expect(report.failedRows).toBe(0);

    expect((await getProductByCode(db, "TS-L"))!.attrs).toEqual({ size: "L" });
    expect((await getProductByCode(db, "TS-S"))!.attrs).toEqual({ size: "S" });
  });

  it("没有配置任何维度时 attrs 为空,不把无关列当属性收进去", async () => {
    const columns = ["产品编码", "产品名称", "颜色", "数量下限", "单价", "币种"];
    const report = await importProductRows(
      db,
      parseWorkbook(toXlsx([["C-1", "帆布包", "黑", 1, 19.0, "CNY"]], columns), "c.xlsx"),
      "c.xlsx",
    );
    expect(report.failedRows).toBe(0);
    expect((await getProductByCode(db, "C-1"))!.attrs).toEqual({});
  });
});
