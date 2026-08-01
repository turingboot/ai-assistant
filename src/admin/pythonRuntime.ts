import { existsSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository root, independent of the process working directory. */
export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function resolveProjectPath(...parts: string[]): string {
  return resolve(projectRoot, ...parts);
}

/** Resolve the local Python worker without assuming a Unix virtualenv layout. */
export function resolvePythonExecutable(configured: string | undefined, purpose: string): string {
  const value = configured?.trim();
  const candidates: string[] = [];
  if (value) {
    candidates.push(value);
    // A Unix-style value is often committed to .env and then used on Windows.
    if (process.platform === "win32" && /^(?:\.\/|\.\\)?\.venv[\\/]bin[\\/]python(?:\.exe)?$/iu.test(value)) {
      candidates.push(resolve(".venv", "Scripts", "python.exe"));
    }
  }
  candidates.push(process.platform === "win32"
    ? resolve(".venv", "Scripts", "python.exe")
    : resolve(".venv", "bin", "python"));
  candidates.push(process.platform === "win32"
    ? resolveProjectPath(".venv", "Scripts", "python.exe")
    : resolveProjectPath(".venv", "bin", "python"));

  const existing = candidates.find((candidate) => isAbsolute(candidate)
    ? existsSync(candidate)
    : existsSync(resolve(candidate)));
  if (existing) return existing;

  // Keep a bare configured command usable when it is provided by PATH.
  if (value && !value.includes("/") && !value.includes("\\")) return value;
  throw new Error(`${purpose} Python executable was not found. Configure ${purpose === "Knowledge OCR" ? "KNOWLEDGE_OCR_PYTHON" : "PDF_PARSER_PYTHON"} or create the project virtualenv.`);
}
