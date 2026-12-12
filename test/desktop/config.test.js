import { describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backendEnv, mergeSettings, newConfig, publicSettings, readConfig, saveConfig, validateSettings } from '../../desktop/config.mjs';

const settings = { baseUrl: 'https://example.com/v1/', model: 'vendor/model', apiKey: 'secret-api-key', shopName: '测试店铺', autoStart: true };
describe('desktop configuration boundary', () => {
  it('validates raw settings and accepts only public fields on initial setup', () => {
    const config = mergeSettings(undefined, { ...settings, dbPassword: 'injected', runtimeEnv: {} });
    expect(config.baseUrl).toBe('https://example.com/v1');
    expect(config.apiKey).toBe(settings.apiKey);
    expect(config.dbPassword).not.toBe('injected');
    expect(config).not.toHaveProperty('runtimeEnv');
    expect(() => mergeSettings(config, { ...settings, baseUrl: 'file:///invalid' })).toThrow('API 地址');
  });
  it('keeps the saved key on the same origin and preserves private profile fields', () => {
    const config = { ...newConfig(validateSettings(settings)), providerId: 'custom', runtimeEnv: { FALLBACK_MODEL: 'other/model' } };
    const next = mergeSettings(config, {
      ...settings, baseUrl: 'https://EXAMPLE.com:443/v2', apiKey: '  ', model: 'replacement',
      providerId: 'injected', runtimeEnv: {}, adminPassword: 'injected',
    });
    expect(next).toEqual({ ...config, baseUrl: 'https://EXAMPLE.com:443/v2', model: 'replacement' });
  });
  it.each(['http://example.com/v1', 'https://other.example.com/v1', 'https://example.com:9443/v1'])(
    'refuses to reuse the saved key at a different origin %s', baseUrl => {
      const config = newConfig(validateSettings(settings));
      const input = { ...settings, baseUrl, apiKey: '' };
      expect(() => mergeSettings(config, input)).toThrow(/新密钥.*清除/);
      expect(() => mergeSettings(config, { ...input, clearApiKey: 'true' })).toThrow(/新密钥.*清除/);
      expect(mergeSettings({ ...config, apiKey: '' }, input).apiKey).toBe('');
    },
  );
  it('accepts an explicit replacement or removal, including a legacy profile with a duplicate key', () => {
    const config = {
      ...newConfig(validateSettings(settings)),
      runtimeEnv: { OPENAI_COMPAT_API_KEY: settings.apiKey, FALLBACK_MODEL: 'other/model' },
    };
    const changed = { ...settings, baseUrl: 'https://new.example.com/v1', apiKey: ' replacement ' };
    const replacement = mergeSettings(config, changed);
    expect(replacement.apiKey).toBe('replacement');
    expect(replacement.runtimeEnv).toEqual({ FALLBACK_MODEL: 'other/model' });
    expect(() => mergeSettings(config, { ...changed, clearApiKey: true })).toThrow(/同时/);
    for (const baseUrl of [config.baseUrl, changed.baseUrl]) {
      const cleared = mergeSettings(config, { ...settings, baseUrl, apiKey: '', clearApiKey: true });
      expect(cleared.apiKey).toBe('');
      expect(cleared).not.toHaveProperty('clearApiKey');
      expect(publicSettings(cleared).hasApiKey).toBe(false);
      expect(JSON.stringify(cleared)).not.toContain(settings.apiKey);
      expect(cleared.runtimeEnv).toEqual({ FALLBACK_MODEL: 'other/model' });
    }
    expect(config.runtimeEnv.OPENAI_COMPAT_API_KEY).toBe(settings.apiKey);
    expect(config.apiKey).toBe(settings.apiKey);
  });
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
  it('requires the original settings when an initialized database survives a missing settings file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'assistant-settings-'));
    try {
      const cluster = join(dir, 'postgres');
      await mkdir(cluster);
      expect(await readConfig(dir, {})).toBeUndefined();
      await writeFile(join(cluster, 'PG_VERSION'), '16');
      await expect(readConfig(dir, {})).rejects.toThrow(/数据库.*同一台电脑.*同一.*用户.*settings\.enc/);
      await expect(readFile(join(dir, 'settings.enc'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(join(cluster, 'PG_VERSION'), 'utf8')).toBe('16');
    } finally { await rm(dir, { recursive: true, force: true }); }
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
      await mkdir(join(dir, 'postgres'));
      await writeFile(join(dir, 'postgres', 'PG_VERSION'), '16');
      expect(await readConfig(dir, storage)).toEqual(config);
      expect((await readFile(join(dir, 'settings.enc'))).includes(Buffer.from(settings.apiKey))).toBe(false);
      await expect(saveConfig(dir, config, { isEncryptionAvailable: () => false })).rejects.toThrow('未保存');
      expect(await readConfig(dir, storage)).toEqual(config);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('does not echo decrypted settings in storage or JSON errors', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'assistant-settings-'));
    const storage = { isEncryptionAvailable: () => true, encryptString: () => Buffer.from('test') };
    try {
      await saveConfig(dir, newConfig(validateSettings(settings)), storage);
      for (const decryptString of [
        () => { throw new Error(`decrypt failed for ${settings.apiKey}`); },
        () => `invalid-json-${settings.apiKey}`,
      ]) {
        await expect(readConfig(dir, { ...storage, decryptString })).rejects.toThrow(
          new Error('设置文件无法解密或已损坏，请保留数据目录并联系维护人员'),
        );
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
