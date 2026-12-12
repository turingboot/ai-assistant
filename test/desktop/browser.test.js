import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserDependencies, downloadChrome, resolveChrome, validateBrowser } from '../../desktop/browser.mjs';

const version = '146.0.7680.31';
const official = `https://storage.googleapis.com/chrome-for-testing-public/${version}/win64/chrome-win64.zip`;
const backendDir = fileURLToPath(new URL('../..', import.meta.url));
const host = { platform: 'win32', env: {} };
const zip = new JSZip();
zip.file('chrome-win64/chrome.exe', 'mock launcher');
zip.file('chrome-win64/chrome.dll', 'mock dll');
const bytes = await zip.generateAsync({ type: 'nodebuffer' });
const metadata = { version, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
let paths, dataDir, fetch, progress;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'desktop-browser-'));
  paths = { dataDir, backendDir, browser: metadata };
  progress = vi.fn();
  fetch = vi.fn(async () => new Response(bytes));
  vi.stubGlobal('fetch', fetch);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dataDir, { recursive: true, force: true });
});

describe('desktop Chrome resolution', () => {
  it('retains an explicit development runtime without a browser manifest', async () => {
    const chrome = join(dataDir, 'dev-chrome');
    await writeFile(chrome, 'dev');
    await expect(resolveChrome({ chrome })).resolves.toBe(chrome);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['ProgramW6432', 'ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'])(
    'prefers a local Chrome in %s and ignores a stale explicit path',
    async directory => {
      const base = join(dataDir, 'local programs');
      const chrome = join(base, 'Google', 'Chrome', 'Application', 'chrome.exe');
      await mkdir(dirname(chrome), { recursive: true });
      await writeFile(chrome, 'Chrome');
      const stale = join(dataDir, 'old.exe');
      await writeFile(stale, 'stale');
      await expect(resolveChrome({ ...paths, chrome: stale }, progress, undefined, { ...host, env: { [directory]: base } })).resolves.toBe(chrome);
      expect(fetch).not.toHaveBeenCalled();
      expect(await readdir(dataDir)).not.toContain('browser');
    },
  );

  it('streams build fingerprints, verifies before unpacking and reuses a healthy cached Chrome offline', async () => {
    fetch.mockImplementation(() => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 2));
        controller.enqueue(bytes.subarray(2, 100));
        controller.enqueue(bytes.subarray(100));
        controller.close();
      },
    })));
    await expect(downloadChrome(version)).resolves.toEqual(metadata);
    const exe = await resolveChrome(paths, progress, undefined, host);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledWith(official, expect.objectContaining({ redirect: 'error', credentials: 'omit' }));
    expect(progress).toHaveBeenCalledWith(expect.stringContaining('100%'));
    expect(await readFile(exe, 'utf8')).toBe('mock launcher');
    expect(await readdir(join(dataDir, 'browser'))).toEqual(['chrome-win64']);
    await expect(resolveChrome(paths, progress, undefined, host)).resolves.toBe(exe);
    expect(fetch).toHaveBeenCalledTimes(2);
    await writeFile(exe, 'bad launcher');
    await expect(resolveChrome(paths, progress, undefined, host)).resolves.toBe(exe);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(await readFile(exe, 'utf8')).toBe('mock launcher');
    await rm(join(dirname(exe), 'chrome.dll'));
    await expect(resolveChrome(paths, progress, undefined, host)).resolves.toBe(exe);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('keeps the last valid browser until a different version has been verified', async () => {
    const exe = await resolveChrome(paths, progress, undefined, host);
    const next = { ...paths, browser: { ...metadata, version: '147.0.0.1' } };
    const altered = Buffer.from(bytes);
    altered[80] ^= 1;
    fetch.mockResolvedValueOnce(new Response(altered));
    await expect(resolveChrome(next, progress, undefined, host)).rejects.toThrow('校验失败');
    expect(await readFile(exe, 'utf8')).toBe('mock launcher');
    expect(await readdir(join(dataDir, 'browser'))).toEqual(['chrome-win64']);
    await expect(resolveChrome(paths, progress, undefined, host)).resolves.toBe(exe);
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(resolveChrome(next, progress, undefined, host)).resolves.toBe(exe);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('does not pin an HTTP 200 portal response as a Chrome release', async () => {
    fetch.mockResolvedValueOnce(new Response('<html>Log in</html>'));
    await expect(downloadChrome(version)).rejects.toThrow('校验失败');
  });

  it.each([
    { version: '../../outside' }, { version: '1.2.3' }, { sha256: '' }, { size: 0 }, { size: 600 * 1024 * 1024 },
  ])('rejects invalid download settings %j before any request', async invalid => {
    const browser = { ...metadata, ...invalid };
    expect(() => validateBrowser(browser)).toThrow('Chrome 下载信息无效');
    await expect(resolveChrome({ ...paths, browser }, progress, undefined, host)).rejects.toThrow('Chrome 下载信息无效');
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['HTTP failure', () => new Response(null, { status: 404 })],
    ['partial body', () => new Response(bytes.subarray(0, -1))],
    ['oversized body', () => new Response(Buffer.alloc(bytes.length + 1))],
    ['wrong hash', () => new Response(Buffer.alloc(bytes.length))],
  ])('cleans temporary files after %s', async (_label, reply) => {
    fetch.mockResolvedValueOnce(reply());
    await expect(resolveChrome(paths, progress, undefined, host)).rejects.toThrow('Chrome');
    expect(await readdir(join(dataDir, 'browser'))).toEqual([]);
  });

  it('rejects a verified archive without the required Windows DLL', async () => {
    const partial = new JSZip();
    partial.file('chrome-win64/chrome.exe', 'test');
    const data = await partial.generateAsync({ type: 'nodebuffer' });
    fetch.mockImplementation(async () => new Response(data));
    const browser = await downloadChrome(version);
    await expect(resolveChrome({ ...paths, browser }, progress, undefined, host)).rejects.toThrow('解压失败');
    expect(await readdir(join(dataDir, 'browser'))).toEqual([]);
  });

  it('honors cancellation during download without leaving a partial executable', async () => {
    const controller = new AbortController();
    const cancel = message => { if (message.includes('%')) controller.abort(new Error('cancelled')); };
    await expect(resolveChrome(paths, cancel, controller.signal, host)).rejects.toThrow('cancelled');
    expect(await readdir(join(dataDir, 'browser'))).toEqual([]);
    await expect(resolveChrome(paths, progress, controller.signal, host)).rejects.toThrow('cancelled');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('resolves the extractor only from packaged dependencies (included: %s)', async included => {
    const backend = join(dataDir, 'backend');
    for (const name of ['whatsapp-web.js', 'puppeteer', '@puppeteer/browsers', 'extract-zip']) {
      const dir = join(name === 'extract-zip' ? dataDir : backend, 'node_modules', name);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'index.js'), '');
    }
    if (!included) {
      expect(() => browserDependencies(backend)).toThrow('extract-zip');
      return;
    }
    const nested = join(backend, 'node_modules', '@puppeteer/browsers', 'node_modules', 'extract-zip');
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, 'index.js'), '');
    expect(browserDependencies(backend).extractZip).toBe(await realpath(join(nested, 'index.js')));
  });
});
