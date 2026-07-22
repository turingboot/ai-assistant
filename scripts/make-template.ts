/**
 * 生成运营用的产品导入模板(含示例行与填写说明)。
 *
 *   npx tsx scripts/make-template.ts [输出路径]
 */
import * as XLSX from "xlsx";

const outPath = process.argv[2] ?? "docs/产品导入模板.xlsx";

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

const examples = [
  ["MUG-350", "陶瓷马克杯", "白色亚光釉,可定制 logo", "350ml", "https://example.com/a.jpg", 1, 99, 12.0, "CNY", 10],
  ["MUG-350", "陶瓷马克杯", "白色亚光釉,可定制 logo", "350ml", "https://example.com/a.jpg", 100, 499, 10.0, "CNY", 10],
  ["MUG-350", "陶瓷马克杯", "白色亚光釉,可定制 logo", "350ml", "https://example.com/a.jpg", 500, "", 8.5, "CNY", 10],
  ["BTL-500", "不锈钢保温杯", "304 双层真空", "500ml", "", 1, "", 35.0, "CNY", 5],
];

const notes = [
  ["填写说明"],
  ["1. 一行 = 一个价格档位。同一个产品编码写多行,就是这个产品的阶梯价。"],
  ["2. 产品编码是唯一标识。重复导入同一编码是【更新】,不会产生重复记录。"],
  ["3. 数量档位是闭区间:写 1–99 时,买 99 件走这一档,买 100 件走下一档。"],
  ["4. 数量上限留空 = 不封顶(最高档这样写)。"],
  ["5. 档位之间不能重叠,否则同一数量会有两个价格,整个产品会导入失败。"],
  ["6. 单价按【元】填写,支持两位小数,如 12.50。"],
  ["7. 起订量留空表示不限;同一产品各行的起订量应一致。"],
  ["8. 只填产品资料、不填价格也可以,该产品会先建档但无法报价。"],
  [""],
  ["导入后系统会给出报告:成功多少行、失败在第几行、原因是什么。"],
  ["失败的行不会写入任何数据,改好后重新导入整个文件即可。"],
];

const book = XLSX.utils.book_new();

const dataSheet = XLSX.utils.aoa_to_sheet([header, ...examples]);
dataSheet["!cols"] = [
  { wch: 12 }, { wch: 16 }, { wch: 28 }, { wch: 14 }, { wch: 26 },
  { wch: 10 }, { wch: 10 }, { wch: 8 }, { wch: 8 }, { wch: 8 },
];
XLSX.utils.book_append_sheet(book, dataSheet, "产品");

const noteSheet = XLSX.utils.aoa_to_sheet(notes);
noteSheet["!cols"] = [{ wch: 80 }];
XLSX.utils.book_append_sheet(book, noteSheet, "填写说明");

XLSX.writeFile(book, outPath);
console.log(`已生成导入模板:${outPath}`);
