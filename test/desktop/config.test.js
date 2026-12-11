import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backendEnv, newConfig, publicSettings, readConfig, saveConfig, validateSettings } from '../../desktop/config.mjs';

const settings = { baseUrl: 'https://example.com/v1/', model: 'vendor/model', apiKey: 'secret-api-key', shopName: '测试店铺', autoStart: true };
describe('desktop configuration boundary', () => {
  it('validates settings and never exposes secrets to the UI', () => {
    const config = newConfig(validateSettings(settings));
    expect(config.baseUrl).toBe('https://example.com/v1');
    expect(config.adminUsername.length).toBeGreaterThanOrEqual(10);
    expect(config.adminPassword.length).toBeGreaterThanOrEqual(20);
    expect(JSON.stringify(publicSettings(config))).not.toContain(settings.apiKey);
    expect(publicSettings(config).hasApiKey).toBe(true);
    for (const baseUrl of ['file:///tmp/private', 'https://user:pass@example.com/v1', 'https://example.com/?key=secret']) {
      expect(() => validateSettings({ ...settings, baseUrl })).toThrow();
    }
  });
  it('normalizes an optional update feed and exposes it in public settings', () => {
    const url = 'https://mirror.example.com/releases/manifest.json';
    expect(validateSettings(settings).updateUrl).toBe('');
    expect(publicSettings(settings).updateUrl).toBe('');
    expect(validateSettings({ ...settings, updateUrl: '   ' }).updateUrl).toBe('');
    const config = newConfig(validateSettings({ ...settings, updateUrl: ` ${url} ` }));
    expect(publicSettings(config).updateUrl).toBe(url);
    for (const secret of ['apiKey', 'dbPassword', 'adminPassword', 'verifyToken']) {
      expect(publicSettings(config)).not.toHaveProperty(secret);
    }
    for (const updateUrl of ['file:///tmp/feed', 'http://mirror.example.com/feed', `${url}#fragment`, 'https://user:pass@example.com/feed']) {
      expect(() => validateSettings({ ...settings, updateUrl })).toThrow();
    }
  });
  it('keeps host model settings, reset flags and CLI credentials out of the backend', () => {
    const config = newConfig(validateSettings(settings));
    const paths = { dataDir: '/private/user', backendDir: '/readonly/backend', chrome: '/readonly/browser/chrome' };
    const env = backendEnv(config, paths, 'postgres://private', 45678, {
      PATH: '/bin', FORCE_SEED: 'true', NODE_OPTIONS: '--import malware', DATABASE_URL: 'postgres://live',
      ADMIN_PASSWORD: 'old', OPENAI_API_KEY: 'other-key', EVOLUTION_ENABLED: 'true',
    });
    expect(env.FORCE_SEED).toBe('0'); expect(env.HOST).toBe('127.0.0.1');
    expect(env.NODE_OPTIONS).toBeUndefined(); expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.DATABASE_URL).toBe('postgres://private'); expect(env.EVOLUTION_ENABLED).toBe('false');
    expect(env.MODEL).toBe('openai-compat/vendor/model');
    expect(env.ADMIN_PASSWORD).toBe(config.adminPassword);
  });
  it('requires OS encryption and round trips credentials without regenerating them', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'assistant-settings-'));
    const config = newConfig(validateSettings(settings));
    const storage = {
      isEncryptionAvailable: () => true,
      encryptString: value => Buffer.from(value).map(byte => byte ^ 0x5a),
      decryptString: value => Buffer.from(value).map(byte => byte ^ 0x5a).toString(),
    };
    try {
      expect(await readConfig(dir, storage)).toBeUndefined();
      await saveConfig(dir, config, storage);
      expect(await readConfig(dir, storage)).toEqual(config);
      expect((await readFile(join(dir, 'settings.enc'))).includes(Buffer.from(settings.apiKey))).toBe(false);
      await expect(saveConfig(dir, config, { isEncryptionAvailable: () => false })).rejects.toThrow('未保存');
      expect(await readConfig(dir, storage)).toEqual(config);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
