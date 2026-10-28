import { expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assertNoPrivateConfig from '../../scripts/desktop/check-package-privacy.cjs';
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
