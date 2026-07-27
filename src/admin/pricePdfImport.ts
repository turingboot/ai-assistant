import { createHash, randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Db } from "../db/client.js";
import { createPriceVersion, createPriceVersionFromExistingSource, type PriceItemInput } from "../domain/priceVersions.js";

const execFileAsync = promisify(execFile);
const MAX_PDF_BYTES = 25 * 1024 * 1024;

interface ParserOutput { parserType: "native" | "ocr"; parserVersion: string; items: PriceItemInput[]; ocr: unknown[]; }

export async function importPricePdf(db: Db, file: File): Promise<{ versionId: number; errors: string[] }> {
  if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) throw new Error("仅支持 PDF 价格表");
  if (file.size === 0 || file.size > MAX_PDF_BYTES) throw new Error("PDF 必须大于 0 且不超过 25MB");
  const buffer = Buffer.from(await file.arrayBuffer());
  if (!buffer.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new Error("文件不是有效 PDF");
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const root = process.env.PRICE_PDF_STORAGE_DIR ?? "data/price-pdfs";
  await mkdir(root, { recursive: true });
  const storagePath = join(root, `${Date.now()}-${randomUUID()}.pdf`);
  await writeFile(storagePath, buffer, { flag: "wx" });
  const python = process.env.PDF_PARSER_PYTHON ?? (process.platform === "win32" ? ".\\.venv\\Scripts\\python.exe" : ".venv/bin/python");
  const { stdout } = await execFileAsync(python, ["scripts/pdf_price_parser.py", storagePath], { maxBuffer: 10 * 1024 * 1024, timeout: 120_000 });
  const parsed = JSON.parse(stdout) as ParserOutput;
  const items = parsed.parserType === "ocr" ? [] : parsed.items;
  const result = createPriceVersion(db, { filename: file.name, storagePath, sha256, fileSize: file.size }, parsed.parserType, items, parsed.parserVersion);
  const errors = [...result.errors];
  if (parsed.parserType === "ocr") errors.push("扫描件 OCR 结果需要人工录入结构化行；报告链接已置空");
  return { versionId: result.versionId, errors };
}

export async function reparseStoredPricePdf(db: Db, versionId: number): Promise<{ versionId: number; errors: string[] }> {
  const source = db.prepare("SELECT p.id, p.storage_path AS storagePath FROM price_versions v JOIN price_source_pdfs p ON p.id = v.source_pdf_id WHERE v.id = ?")
    .get(versionId) as { id: number; storagePath: string } | undefined;
  if (!source) throw new Error("Price version not found");
  const python = process.env.PDF_PARSER_PYTHON ?? (process.platform === "win32" ? ".\\.venv\\Scripts\\python.exe" : ".venv/bin/python");
  const { stdout } = await execFileAsync(python, ["scripts/pdf_price_parser.py", source.storagePath], { maxBuffer: 10 * 1024 * 1024, timeout: 120_000 });
  const parsed = JSON.parse(stdout) as ParserOutput;
  const items = parsed.parserType === "ocr" ? [] : parsed.items;
  const result = createPriceVersionFromExistingSource(db, source.id, parsed.parserType, items, parsed.parserVersion);
  const errors = [...result.errors];
  if (parsed.parserType === "ocr") errors.push("扫描件 OCR 结果需要人工录入结构化行；报告链接已置空。");
  return { versionId: result.versionId, errors };
}

/** Discard an unapproved draft and its source file when no version still uses it. */
export async function discardPricePdfDraft(db: Db, versionId: number): Promise<boolean> {
  const source = db.prepare(`SELECT v.status, p.id AS sourceId, p.storage_path AS storagePath
    FROM price_versions v JOIN price_source_pdfs p ON p.id = v.source_pdf_id WHERE v.id = ?`)
    .get(versionId) as { status: string; sourceId: number; storagePath: string } | undefined;
  if (!source || !["draft", "needs_review"].includes(source.status)) return false;

  const removeSource = db.transaction(() => {
    db.prepare("DELETE FROM price_versions WHERE id = ?").run(versionId);
    const remaining = db.prepare("SELECT COUNT(*) AS count FROM price_versions WHERE source_pdf_id = ?")
      .get(source.sourceId) as { count: number };
    if (remaining.count > 0) return false;
    db.prepare("DELETE FROM price_source_pdfs WHERE id = ?").run(source.sourceId);
    return true;
  })();

  if (removeSource) {
    const storageRoot = resolve(process.env.PRICE_PDF_STORAGE_DIR ?? "data/price-pdfs");
    const storedFile = resolve(source.storagePath);
    const pathWithinStorage = relative(storageRoot, storedFile);
    if (pathWithinStorage && !pathWithinStorage.startsWith("..") && !isAbsolute(pathWithinStorage)) {
      await unlink(storedFile).catch(() => undefined);
    }
  }
  return true;
}
