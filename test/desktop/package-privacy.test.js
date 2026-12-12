import { expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import assertNoPrivateConfig from '../../scripts/desktop/check-package-privacy.cjs';
import afterPack from '../../scripts/desktop/after-pack.cjs';
import { readConfig, newConfig, saveConfig, validateSettings } from '../../desktop/config.mjs';

it.each(['bootstrap.json', '.env', '.env.production', 'settings.enc', 'settings.enc.tmp'])(
  'rejects a stale private %s file before packaging', async name => {
    const dir = await mkdtemp(join(tmpdir(), 'assistant-package-privacy-'));
    try {
      await mkdir(join(dir, 'nested'));
      await assertNoPrivateConfig(dir);
      await writeFile(join(dir, 'nested', name), 'private-test-value');
      await expect(assertNoPrivateConfig(dir)).rejects.toThrow('Refusing to package private configuration');
    } finally { await rm(dir, { recursive: true, force: true }); }
  },
);

it.each([
  'db/seed-data.sql', 'db/migrations/seed-data.sql', 'data/backup.SQL.gz', 'scripts/load-seed.js',
  'nested/extra.AICATALOG', 'node_modules/example/bundle.aicatalog', 'db/products.sql',
])('rejects preloaded desktop data at %s', async file => {
  const dir = await mkdtemp(join(tmpdir(), 'assistant-reject-data-'));
  try {
    const target = join(dir, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, 'fixture');
    await expect(assertNoPrivateConfig(dir)).rejects.toThrow('Refusing to package business data');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('checks the installed tree for migrations, the manual importer and a clean runtime', async () => {
  const appOutDir = await mkdtemp(join(tmpdir(), 'assistant-empty-install-'));
  const backend = join(appOutDir, 'resources/backend');
  const vendor = join(appOutDir, 'resources/vendor');
  try {
    await mkdir(join(vendor, 'pgsql/share/extension'), { recursive: true });
    await writeFile(join(vendor, 'pgsql/share/extension/vector--0.8.1.sql'), 'fixture');
    await mkdir(join(backend, 'db/migrations'), { recursive: true });
    await writeFile(join(backend, 'db/migrations/001_postgres.sql'), 'fixture');
    await writeFile(join(backend, 'package.json'), '{"dependencies":{}}');
    await mkdir(join(backend, 'scripts'));
    await expect(afterPack({ appOutDir })).rejects.toThrow('import-catalog.js');
    await writeFile(join(backend, 'scripts/import-catalog.js'), 'fixture');
    await expect(afterPack({ appOutDir })).resolves.toBeUndefined();
    await writeFile(join(vendor, 'extra.aicatalog'), 'fixture');
    await expect(afterPack({ appOutDir })).rejects.toThrow('Refusing to package business data');
    await rm(join(vendor, 'extra.aicatalog'));
    await writeFile(join(backend, 'db/seed-data.sql'), 'fixture');
    await expect(afterPack({ appOutDir })).rejects.toThrow('Refusing to package business data');
  } finally { await rm(appOutDir, { recursive: true, force: true }); }
});

it('first launch waits for manual configuration and preserves it on subsequent launches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'assistant-manual-config-'));
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value).map(byte => byte ^ 0x5a),
    decryptString: value => Buffer.from(value).map(byte => byte ^ 0x5a).toString(),
  };
  try {
    expect(await readConfig(dir, storage)).toBeUndefined();
    const config = newConfig(validateSettings({ baseUrl: 'https://example.com/v1', model: 'chosen-model', apiKey: 'manually-entered-test-key', shopName: '本店', autoStart: false }));
    await saveConfig(dir, config, storage);
    expect(await readConfig(dir, storage)).toEqual(config);
    await writeFile(join(dir, 'settings.enc'), 'corrupted');
    await expect(readConfig(dir, storage)).rejects.toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
