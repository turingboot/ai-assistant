import { createHash, randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Database } from "../db/database.js";
import { createPriceVersion, createPriceVersionFromExistingSource, type PriceItemInput } from "../domain/postgres/priceVersions.js";
import { resolveProjectPath, resolvePythonExecutable } from "./pythonRuntime.js";

const execFileAsync = promisify(execFile);
const MAX_PDF_BYTES = 25 * 1024 * 1024;

interface ParserOutput { parserType: "native" | "ocr"; parserVersion: string; items: PriceItemInput[]; ocr: unknown[]; }

export async function importPricePdf(db: Database, file: File): Promise<{ versionId: number; errors: string[] }> {
  if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) throw new Error("仅支持 PDF 价格表");
  if (file.size === 0 || file.size > MAX_PDF_BYTES) throw new Error("PDF 必须大于 0 且不超过 25MB");
  const buffer = Buffer.from(await file.arrayBuffer());
  if (!buffer.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new Error("文件不是有效 PDF");
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const root = process.env.PRICE_PDF_STORAGE_DIR
    ? resolve(process.env.PRICE_PDF_STORAGE_DIR)
    : resolveProjectPath("data", "price-pdfs");
  await mkdir(root, { recursive: true });
  const storagePath = join(root, `${Date.now()}-${randomUUID()}.pdf`);
  await writeFile(storagePath, buffer, { flag: "wx" });
  const python = resolvePythonExecutable(process.env.PDF_PARSER_PYTHON, "Price PDF parser");
  const { stdout } = await execFileAsync(python, [resolveProjectPath("scripts", "pdf_price_parser.py"), storagePath], { maxBuffer: 10 * 1024 * 1024, timeout: 120_000 });
  const parsed = JSON.parse(stdout) as ParserOutput;
  const items = parsed.parserType === "ocr" ? [] : parsed.items;
  const result = await createPriceVersion(db, { filename: file.name, storagePath, sha256, fileSize: file.size }, parsed.parserType, items, parsed.parserVersion);
  const errors = [...result.errors];
  if (parsed.parserType === "ocr") errors.push("扫描件 OCR 结果需要人工录入结构化行；报告链接已置空");
  return { versionId: result.versionId, errors };
}

export async function reparseStoredPricePdf(db: Database, versionId: number): Promise<{ versionId: number; errors: string[] }> {
  const source = (await db.query<{ id: number; storagePath: string }>(
    "SELECT p.id, p.storage_path AS \"storagePath\" FROM price_versions v JOIN price_source_pdfs p ON p.id = v.source_pdf_id WHERE v.id = $1",
    [versionId],
  )).rows[0];
  if (!source) throw new Error("Price version not found");
  const python = resolvePythonExecutable(process.env.PDF_PARSER_PYTHON, "Price PDF parser");
  const { stdout } = await execFileAsync(python, [resolveProjectPath("scripts", "pdf_price_parser.py"), source.storagePath], { maxBuffer: 10 * 1024 * 1024, timeout: 120_000 });
  const parsed = JSON.parse(stdout) as ParserOutput;
  const items = parsed.parserType === "ocr" ? [] : parsed.items;
  const result = await createPriceVersionFromExistingSource(db, source.id, parsed.parserType, items, parsed.parserVersion);
  const errors = [...result.errors];
  if (parsed.parserType === "ocr") errors.push("扫描件 OCR 结果需要人工录入结构化行；报告链接已置空。");
  return { versionId: result.versionId, errors };
}

/** Discard an unapproved draft and its source file when no version still uses it. */
export async function discardPricePdfDraft(db: Database, versionId: number): Promise<boolean> {
  const source = (await db.query<{ status: string; sourceId: number; storagePath: string }>(
    `SELECT v.status, p.id AS "sourceId", p.storage_path AS "storagePath"
     FROM price_versions v JOIN price_source_pdfs p ON p.id = v.source_pdf_id WHERE v.id = $1`,
    [versionId],
  )).rows[0];
  if (!source || !["draft", "needs_review"].includes(source.status)) return false;

  const removeSource = await db.withTransaction(async (client) => {
    await client.query("DELETE FROM price_versions WHERE id = $1", [versionId]);
    const remaining = (await client.query<{ count: string }>(
      "SELECT COUNT(*) AS count FROM price_versions WHERE source_pdf_id = $1",
      [source.sourceId],
    )).rows[0]!;
    if (Number(remaining.count) > 0) return false;
    await client.query("DELETE FROM price_source_pdfs WHERE id = $1", [source.sourceId]);
    return true;
  });

  if (removeSource) {
    const storageRoot = process.env.PRICE_PDF_STORAGE_DIR
      ? resolve(process.env.PRICE_PDF_STORAGE_DIR)
      : resolveProjectPath("data", "price-pdfs");
    const storedFile = resolve(source.storagePath);
    const pathWithinStorage = relative(storageRoot, storedFile);
    if (pathWithinStorage && !pathWithinStorage.startsWith("..") && !isAbsolute(pathWithinStorage)) {
      await unlink(storedFile).catch(() => undefined);
    }
  }
  return true;
}
