import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { build } from 'esbuild';
import { nsisCache } from '../../desktop/differential.mjs';
import { DesktopUpdater, validateManifest } from '../../desktop/updater.mjs';
import { buildUpdateManifest } from '../../scripts/desktop/build-update-manifest.mjs';

const require = createRequire(import.meta.url);
const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap');
const name = 'AI-Assistant-Setup-2.0.0-x64.exe';
const oldBytes = randomBytes(2 * 1024 * 1024);
const newBytes = Buffer.concat([Buffer.from('new header'), oldBytes.subarray(0, 1024 * 1024),
  Buffer.from('a new section'), oldBytes.subarray(1024 * 1024), Buffer.from('footer')]);
let root, base, manifest, blockMap, dataDir;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'installer delta '));
  const dir = join(root, 'release');
  const path = nsisCache(root);
  base = { path, node: process.execPath, script: join(root, 'index.cjs') };
  await mkdir(dir);
  await mkdir(dirname(path));
  await mkdir(join(root, 'desktop'));
  for (const folder of [root, join(root, 'desktop')]) {
    await writeFile(join(folder, 'package.json'), JSON.stringify({ version: '2.0.0' }));
  }
  await writeFile(join(dir, name), newBytes);
  await buildBlockMap(join(dir, name), 'gzip', join(dir, name + '.blockmap'));
  blockMap = await readFile(join(dir, name + '.blockmap'));
  manifest = await buildUpdateManifest({ rootDir: root, dir, privateKeyPem: '' });
  await build({ entryPoints: [resolve('scripts/desktop/installer-blockmap.cjs')], outfile: base.script,
    bundle: true, platform: 'node', target: 'node22', minify: true });
});
afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });
beforeEach(async () => {
  dataDir = await mkdtemp(join(root, 'client-'));
  await writeFile(base.path, oldBytes);
});

function client(mode = 'normal') {
  const requests = [];
  const states = [];
  const updater = new DesktopUpdater({
    currentVersion: '1.0.0', dataDir, platform: 'win32', feedUrl: 'https://example.invalid/latest/manifest.json',
    onStatus: state => states.push(state), differentialBase: base,
    fetchImpl: async (url, { headers, signal }) => {
      const filename = new URL(url).pathname.split('/').at(-1);
      if (filename === 'manifest.json') return Response.json(manifest);
      if (filename === name + '.blockmap') {
        requests.push({ map: true });
        return new Response(mode === 'bad index' ? Buffer.alloc(blockMap.length) : blockMap);
      }
      expect(filename).toBe(name);
      if (!headers.range) {
        requests.push({ full: true });
        return new Response(mode === 'bad full' ? Buffer.alloc(newBytes.length) : newBytes);
      }
      const [, startText, endText] = /^bytes=(\d+)-(\d+)$/.exec(headers.range);
      const start = Number(startText), end = Number(endText);
      const payload = newBytes.subarray(start, end + 1);
      requests.push({ range: payload.length });
      if (mode === 'cancel') {
        updater.cancelDownload();
        signal.throwIfAborted();
      }
      if (mode === 'unsupported') return new Response(newBytes);
      const body = mode === 'truncated' ? payload.subarray(1) : mode.startsWith('bad') ? Buffer.alloc(payload.length) : payload;
      return new Response(body, { status: 206, headers: {
        'content-range': `bytes ${mode === 'wrong range' ? start + 1 : start}-${end}/${newBytes.length}`,
      } });
    },
  });
  return { updater, states, requests };
}

it('uses the NSIS cache, a real v2 block map and only changed ranges despite shifted offsets', async () => {
  const pkg = require('../../desktop/package.json');
  expect(base.path).toBe(join(root, pkg.name + '-updater', 'installer.exe'));
  expect(manifest.windowsX64.installer.blockMap).toEqual({
    size: blockMap.length, sha256: createHash('sha256').update(blockMap).digest('hex'),
  });
  const { updater, states, requests } = client();
  expect((await updater.downloadUpdate()).phase).toBe('ready');
  expect(requests[0]).toEqual({ map: true });
  expect(requests.some(r => r.full)).toBe(false);
  const downloaded = requests.reduce((n, r) => n + (r.range || 0), blockMap.length);
  expect(downloaded).toBeLessThan(newBytes.length / 2);
  expect(states.some(s => s.message?.includes('增量'))).toBe(true);
  expect((await readFile(updater.downloadedPath)).equals(newBytes)).toBe(true);
  expect((await readFile(base.path)).equals(oldBytes)).toBe(true);
  expect(await readdir(updater.updatesDir())).toEqual(['AI-Assistant-2.0.0.exe']);
});

it.each(['missing', 'bad index', 'unsupported', 'wrong range', 'truncated', 'bad bytes'])(
  'falls back to a full verified installer when differential transfer fails (%s)', async mode => {
    if (mode === 'missing') await rm(base.path);
    const { updater, requests } = client(mode);
    expect((await updater.downloadUpdate()).phase).toBe('ready');
    expect(requests.filter(r => r.full)).toHaveLength(1);
    if (mode === 'bad index') expect(requests.some(r => r.range)).toBe(false);
    expect((await readFile(updater.downloadedPath)).equals(newBytes)).toBe(true);
    expect(await readdir(updater.updatesDir())).toEqual(['AI-Assistant-2.0.0.exe']);
  },
);
it('rejects a corrupted full installer after a corrupted delta', async () => {
  const { updater } = client('bad full');
  await expect(updater.downloadUpdate()).rejects.toThrow('SHA-256');
  expect(updater.downloadedPath).toBeUndefined();
  expect(await readdir(updater.updatesDir())).toEqual([]);
});
it('never starts a full transfer after the user cancels an active delta', async () => {
  const { updater, requests } = client('cancel');
  expect((await updater.downloadUpdate()).phase).toBe('available');
  expect(requests.some(r => r.range)).toBe(true);
  expect(requests.some(r => r.full)).toBe(false);
  expect(updater.downloadedPath).toBeUndefined();
  const retry = client();
  expect((await retry.updater.downloadUpdate()).phase).toBe('ready');
  expect(retry.requests.some(r => r.range)).toBe(true);
  expect(retry.requests.some(r => r.full)).toBe(false);
});
it('ignores an unusable optional index without weakening installer verification', () => {
  const copy = structuredClone(manifest);
  copy.windowsX64.installer.blockMap.size = 12 * 1024 * 1024;
  expect(validateManifest(copy, 'https://example.invalid/manifest.json').installer.blockMap).toBeUndefined();
  copy.windowsX64.installer.sha256 = 'invalid';
  expect(() => validateManifest(copy, 'https://example.invalid/manifest.json')).toThrow('SHA-256');
});
