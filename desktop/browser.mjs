import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join, relative, sep } from 'node:path';

const maxBytes = 512 * 1024 * 1024;
const validVersion = version => typeof version === 'string' && /^\d{1,5}(?:\.\d{1,5}){3}$/.test(version);
const require = createRequire(import.meta.url);

export function validateBrowser(browser) {
  if (!validVersion(browser?.version) || typeof browser.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(browser.sha256)
    || !Number.isSafeInteger(browser.size) || browser.size <= 0 || browser.size > maxBytes) {
    throw new Error('Chrome 下载信息无效，请重新安装应用。');
  }
}

// Follow WhatsApp's own Puppeteer dependency chain, including nested npm installs.
// Never load an extractor found in an ancestor of the packaged backend.
export function browserDependencies(backendDir) {
  const root = join(realpathSync(backendDir), 'node_modules');
  const dependency = (parent, name) => {
    const file = realpathSync(createRequire(parent).resolve(name));
    const path = relative(root, file);
    if (isAbsolute(path) || path.split(sep)[0] === '..') throw new Error(`浏览器组件不在安装目录中：${name}`);
    return file;
  };
  const whatsapp = dependency(join(backendDir, 'package.json'), 'whatsapp-web.js');
  const puppeteer = dependency(whatsapp, 'puppeteer');
  const browsers = dependency(puppeteer, '@puppeteer/browsers');
  return { puppeteer, extractZip: dependency(browsers, 'extract-zip') };
}

// The build hashes the official archive without shipping it. The client streams
// the same bytes to a private temporary file and verifies them before extraction.
export async function downloadChrome(version, { archive, expected, onProgress, signal } = {}) {
  if (!validVersion(version)) throw new Error('Chrome 版本号无效');
  const url = `https://storage.googleapis.com/chrome-for-testing-public/${version}/win64/chrome-win64.zip`;
  const timeout = AbortSignal.timeout(15 * 60 * 1000);
  const request = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const hash = createHash('sha256');
  let size = 0, lastPercent = -1;
  const signature = Buffer.alloc(4);
  const file = archive ? await open(archive, 'wx', 0o600) : undefined;
  try {
    const response = await fetch(url, { signal: request, redirect: 'error', credentials: 'omit' });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error(`Chrome 下载失败（HTTP ${response.status}）`);
    }
    for await (const chunk of response.body) {
      request.throwIfAborted();
      if (size < signature.length) signature.set(chunk.subarray(0, signature.length - size), size);
      size += chunk.length;
      if (size > (expected?.size ?? maxBytes)) throw new Error('Chrome 文件大小异常');
      hash.update(chunk);
      if (file) await file.writeFile(chunk);
      if (expected) {
        const percent = Math.floor(size * 100 / expected.size);
        if (percent !== lastPercent) onProgress?.(`未检测到系统 Chrome，正在下载 WhatsApp 所需的浏览器… ${percent}%`);
        lastPercent = percent;
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code === 'ENOSPC') throw new Error('磁盘空间不足，无法下载 Chrome。');
    throw new Error('无法下载 Chrome，请检查网络，或自行安装 Google Chrome 后重试。', { cause: error });
  } finally {
    await file?.close();
  }
  const sha256 = hash.digest('hex');
  // A proxy can return a login page with HTTP 200. Never pin that as a release.
  if (signature.readUInt32LE() !== 0x04034b50 || (expected && (size !== expected.size || sha256 !== expected.sha256))) {
    throw new Error('Chrome 下载文件校验失败，请重试，或自行安装 Google Chrome。');
  }
  return { version, size, sha256 };
}

async function usableFile(file) {
  const info = await lstat(file).catch(() => undefined);
  return info?.isFile() && info.size > 0;
}

async function browserStamp(directory, { version, size, sha256 }) {
  const exe = join(directory, 'chrome.exe');
  const dll = await lstat(join(directory, 'chrome.dll'));
  if (!dll.isFile() || !dll.size || !await usableFile(exe)) throw new Error('Chrome 组件不完整');
  // Check the small launcher on each boot, without hashing a 260 MB DLL on startup.
  const exeHash = createHash('sha256').update(await readFile(exe)).digest('hex');
  return JSON.stringify({ version, size, sha256, exeHash, dllSize: dll.size, dllModified: dll.mtimeMs });
}

export async function resolveChrome(paths, onProgress = () => {}, signal, host = process) {
  signal?.throwIfAborted();
  // A developer or a legacy offline package may supply an explicit Chrome path.
  if (!paths.browser && paths.chrome && isAbsolute(paths.chrome) && await stat(paths.chrome).then(s => s.isFile(), () => false)) return paths.chrome;
  if (host.platform !== 'win32') throw new Error('未找到 Chrome，请检查本机开发环境中的浏览器路径。');
  const { ProgramFiles, ProgramW6432, LOCALAPPDATA } = host.env;
  for (const base of new Set([ProgramW6432, ProgramFiles, host.env['ProgramFiles(x86)'], LOCALAPPDATA])) {
    if (!base || !isAbsolute(base)) continue;
    const exe = join(base, 'Google', 'Chrome', 'Application', 'chrome.exe');
    if (await usableFile(exe)) return exe;
  }

  const { browser, dataDir, backendDir } = paths;
  validateBrowser(browser);
  const root = join(dataDir, 'browser');
  const cached = join(root, 'chrome-win64');
  const exe = join(cached, 'chrome.exe');
  try {
    const stamp = await readFile(join(cached, '.verified'), 'utf8');
    if (stamp === await browserStamp(cached, browser)) return exe;
  } catch { /* Incomplete cache. Keep it until a verified replacement is ready. */ }

  signal?.throwIfAborted();
  onProgress('未检测到系统 Chrome，正在准备下载 WhatsApp 浏览器…');
  let extract;
  try { extract = require(browserDependencies(backendDir).extractZip); }
  catch (error) { throw new Error('Chrome 解压组件不完整，请重新安装应用，或自行安装 Google Chrome 后重试。', { cause: error }); }
  await mkdir(root, { recursive: true });
  const staging = await mkdtemp(join(root, 'install-'));
  const archive = join(staging, 'browser.zip');
  try {
    await downloadChrome(browser.version, { archive, expected: browser, onProgress, signal });
    signal?.throwIfAborted();
    onProgress('下载校验通过，正在解压 Chrome…');
    const folder = join(staging, 'chrome-win64');
    try {
      await extract(archive, { dir: staging, onEntry: () => signal?.throwIfAborted() });
      await writeFile(join(folder, '.verified'), await browserStamp(folder, browser), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      signal?.throwIfAborted();
      throw new Error('Chrome 解压失败，请检查可用磁盘空间，或自行安装 Google Chrome 后重试。', { cause: error });
    }
    signal?.throwIfAborted();
    await rm(cached, { recursive: true, force: true, maxRetries: 3 });
    await rename(folder, cached);
    return exe;
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 3 });
  }
}
