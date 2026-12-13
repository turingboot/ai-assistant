import { open } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";
import { createPostgresDb } from "../src/db/postgres.js";
import { CatalogError, importCatalog, maxCatalogSize } from "../src/domain/postgres/catalogImport.js";

async function readArchive(file: string | undefined): Promise<Buffer> {
  if (!file || !isAbsolute(file) || extname(file).toLowerCase() !== ".aicatalog") {
    throw new CatalogError("请选择 .aicatalog 资料包。");
  }
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > maxCatalogSize) throw new CatalogError("资料包大小异常。");
    const data = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead !== data.length) throw new CatalogError("读取资料包失败，请重新选择。");
    return data;
  } finally {
    await handle.close();
  }
}

try {
  const archive = await readArchive(process.argv[2]);
  if (!process.env.DATABASE_URL) throw new CatalogError("本地数据库未启动。");
  const db = await createPostgresDb(process.env.DATABASE_URL);
  try {
    const result = await importCatalog(db, archive);
    if (result.status === "skipped") {
      console.log("本机已有资料，已自动跳过导入。原有资料已保留，可直接启动服务。");
    } else {
      const { products, prices, documents, faqs } = result.counts;
      console.log(`已导入 ${products} 个商品、${prices} 条当前价格、${documents} 份知识文档及 ${faqs} 条 FAQ。`);
    }
  } finally {
    await db.close();
  }
} catch (error) {
  // PostgreSQL errors may contain the query or original data. Never forward them to the UI.
  console.error(error instanceof CatalogError ? error.message : "导入失败，请检查文件访问权限和本地数据库后重试。");
  process.exitCode = 1;
}
