import { expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { assertBackendDependencies } from '../../desktop/dependencies.mjs';

const require = createRequire(import.meta.url);
const { getFileMatchers, copyFiles } = require('app-builder-lib/out/fileMatcher');
const { Platform } = require('app-builder-lib');
const { removeUnusedLanguagesIfNeeded } = require('app-builder-lib/out/electron/ElectronFramework');
const yaml = require('js-yaml');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const readConfig = async () => yaml.load(await readFile(join(root, 'desktop/electron-builder.yml'), 'utf8'));

it('keeps the compiled admin UI independent of its build tools in the production install', async () => {
  const manifest = require('../../package.json');
  const { packages } = require('../../package-lock.json');
  for (const name of ['vite', '@tailwindcss/vite', 'react', 'react-dom', 'lucide-react', 'esbuild']) {
    expect(manifest.devDependencies[name]).toBeDefined();
    expect(manifest.dependencies[name]).toBeUndefined();
    expect(packages[`node_modules/${name}`].dev).toBe(true);
  }
  expect(packages['node_modules/@typescript/typescript-win32-x64'].dev).toBe(true);
  for (const name of ['@earendil-works/pi-coding-agent', 'pg', 'whatsapp-web.js', 'pdf-parse', 'xlsx']) {
    expect(manifest.dependencies[name]).toBeDefined();
    expect(packages[`node_modules/${name}`].dev).not.toBe(true);
  }
});

it('keeps English and both Chinese Electron locales without removing license files', async () => {
  const appOutDir = await mkdtemp(join(tmpdir(), 'assistant-electron-locales-'));
  const locales = join(appOutDir, 'locales');
  try {
    await mkdir(locales);
    for (const name of ['en-US.pak', 'zh-CN.pak', 'zh-TW.pak', 'fr.pak', 'LICENSE']) {
      await writeFile(join(locales, name), 'fixture');
    }
    const config = await readConfig();
    await removeUnusedLanguagesIfNeeded({
      appOutDir,
      packager: {
        platform: Platform.WINDOWS, config, platformSpecificBuildOptions: config.win,
        getResourcesDir: dir => join(dir, 'resources'),
      },
    });
    expect((await readdir(locales)).sort()).toEqual(['LICENSE', 'en-US.pak', 'zh-CN.pak', 'zh-TW.pak']);
  } finally { await rm(appOutDir, { recursive: true, force: true }); }
});

it('copies backend dependencies, including scoped and nested packages, with the real installer filters', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'assistant-resource-copy-'));
  const backend = join(fixture, 'dist/desktop/backend');
  const resources = join(fixture, 'installed/resources');
  const files = [
    'scripts/import-catalog.js',
    'db/migrations/001_postgres.sql',
    'public/admin-ui/index.html',
    'public/admin-ui/assets/main.js',
    'node_modules/dotenv/package.json',
    'node_modules/pg/lib/index.js',
    'node_modules/pg/LICENSE',
    'node_modules/@scope/provider/index.js',
    'node_modules/@scope/provider/node_modules/nested/index.js',
    'node_modules/native-addon/addon.node',
  ];
  const excluded = [
    'node_modules/.cache/temporary', 'node_modules/dotenv/.env', 'bootstrap.json', 'settings.enc',
    'scripts/import-catalog.js.map', 'public/admin-ui/assets/main.js.map', 'node_modules/pg/lib/index.js.map',
    'node_modules/@scope/provider/node_modules/nested/index.d.ts.map',
  ];
  try {
    for (const file of [...files, ...excluded]) {
      await mkdir(dirname(join(backend, file)), { recursive: true });
      await writeFile(join(backend, file), 'fixture');
    }
    await mkdir(join(fixture, 'dist/desktop/vendor'), { recursive: true });
    const config = await readConfig();
    const matchers = getFileMatchers(config, 'extraResources', resources, {
      defaultSrc: fixture, globalOutDir: join(fixture, 'dist/installer'), customBuildOptions: {}, macroExpander: value => value,
    });
    await copyFiles(matchers);
    for (const file of files) expect(await readFile(join(resources, 'backend', file), 'utf8')).toBe('fixture');
    for (const file of excluded) {
      await expect(readFile(join(resources, 'backend', file))).rejects.toMatchObject({ code: 'ENOENT' });
    }
  } finally { await rm(fixture, { recursive: true, force: true }); }
});

it('rejects ancestor dependencies that could make a checkout smoke test falsely pass', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'assistant-dependency-boundary-'));
  const backend = join(fixture, 'installed/resources/backend');
  const external = join(fixture, 'node_modules/dotenv');
  try {
    await mkdir(backend, { recursive: true });
    await mkdir(external, { recursive: true });
    await writeFile(join(backend, 'package.json'), JSON.stringify({ dependencies: { dotenv: '1.0.0' } }));
    await writeFile(join(external, 'package.json'), JSON.stringify({ name: 'dotenv', main: 'index.js' }));
    await writeFile(join(external, 'index.js'), 'module.exports = {};');
    expect(await realpath(createRequire(join(backend, 'package.json')).resolve('dotenv'))).toBe(await realpath(join(external, 'index.js')));
    await expect(assertBackendDependencies(backend)).rejects.toThrow('dotenv');
    await mkdir(join(backend, 'node_modules'));
    await symlink(external, join(backend, 'node_modules/dotenv'), 'junction');
    await expect(assertBackendDependencies(backend)).rejects.toThrow('dotenv');
    await rm(join(backend, 'node_modules/dotenv'));
    await mkdir(join(backend, 'node_modules/dotenv'));
    await writeFile(join(backend, 'node_modules/dotenv/package.json'), JSON.stringify({ name: 'dotenv' }));
    await expect(assertBackendDependencies(backend)).resolves.toBeUndefined();
  } finally { await rm(fixture, { recursive: true, force: true }); }
});
