import { expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { assertBackendDependencies } from '../../desktop/dependencies.mjs';

const require = createRequire(import.meta.url);
const { getFileMatchers, copyFiles } = require('app-builder-lib/out/fileMatcher');
const yaml = require('js-yaml');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

it('copies backend dependencies, including scoped and nested packages, with the real installer filters', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'assistant-resource-copy-'));
  const backend = join(fixture, 'dist/desktop/backend');
  const resources = join(fixture, 'installed/resources');
  const files = [
    'scripts/load-seed.js',
    'node_modules/dotenv/package.json',
    'node_modules/pg/lib/index.js',
    'node_modules/@scope/provider/index.js',
    'node_modules/@scope/provider/node_modules/nested/index.js',
    'node_modules/native-addon/addon.node',
  ];
  try {
    for (const file of [...files, 'node_modules/.cache/temporary', 'node_modules/dotenv/.env', 'bootstrap.json', 'settings.enc']) {
      await mkdir(dirname(join(backend, file)), { recursive: true });
      await writeFile(join(backend, file), 'fixture');
    }
    await mkdir(join(fixture, 'dist/desktop/vendor'), { recursive: true });
    const config = yaml.load(await readFile(join(root, 'desktop/electron-builder.yml'), 'utf8'));
    const matchers = getFileMatchers(config, 'extraResources', resources, {
      defaultSrc: fixture, globalOutDir: join(fixture, 'dist/installer'), customBuildOptions: {}, macroExpander: value => value,
    });
    await copyFiles(matchers);
    for (const file of files) expect(await readFile(join(resources, 'backend', file), 'utf8')).toBe('fixture');
    for (const file of ['bootstrap.json', 'settings.enc', 'node_modules/dotenv/.env', 'node_modules/.cache/temporary']) {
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
