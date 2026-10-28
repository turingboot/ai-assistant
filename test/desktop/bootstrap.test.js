import { expect, it } from 'vitest';
import { createBootstrap, configFromBootstrap } from '../../desktop/bootstrap.mjs';
import { backendEnv, publicSettings } from '../../desktop/config.mjs';
it('automatically carries working website models, fallback, embeddings and admin credentials into the private install', () => {
  const source = {
    MODEL: 'openai-compat/working-model', OPENAI_COMPAT_BASE_URL: 'https://gateway.example/v1', OPENAI_COMPAT_API_KEY: 'primary-secret',
    FALLBACK_MODEL: 'deepseek/working-fallback', DEEPSEEK_API_KEY: 'fallback-secret',
    EMBEDDING_API_URL: 'https://embeddings.example/v1', EMBEDDING_API_KEY: 'embedding-secret', EMBEDDING_MODEL: 'embedding-3', EMBEDDING_DIMENSION: '2048',
    ADMIN_USERNAME: 'website_operator', ADMIN_PASSWORD: 'website-password-at-least-20', SHOP_NAME: 'My Shop',
    TAVILY_API_KEY: 'search-secret', OPENAI_COMPAT_MAX_TOKENS: '8192',
    DATABASE_URL: 'postgres://live-production', POSTGRES_PASSWORD: 'do-not-copy',
    FORCE_SEED: '1', NODE_OPTIONS: '--import untrusted', WHATSAPP_WEB_EXECUTABLE_PATH: '/Mac/Chrome',
  };
  const bundle = createBootstrap(source);
  expect(bundle.env.DATABASE_URL).toBeUndefined(); expect(bundle.env.NODE_OPTIONS).toBeUndefined();
  const config = configFromBootstrap(bundle);
  const installed = backendEnv(config, { dataDir: '/user', backendDir: '/app/backend', chrome: '/bundled/chrome.exe' }, 'postgres://new-private', 45678);
  for (const key of ['MODEL', 'FALLBACK_MODEL', 'DEEPSEEK_API_KEY', 'OPENAI_COMPAT_API_KEY', 'EMBEDDING_API_KEY', 'EMBEDDING_DIMENSION', 'TAVILY_API_KEY', 'ADMIN_USERNAME', 'ADMIN_PASSWORD']) expect(installed[key]).toBe(source[key]);
  expect(installed.DATABASE_URL).toBe('postgres://new-private'); expect(installed.FORCE_SEED).toBe('0');
  expect(installed.WHATSAPP_WEB_EXECUTABLE_PATH).toBe('/bundled/chrome.exe');
  expect(config.dbPassword).not.toBe(source.POSTGRES_PASSWORD);
  expect(JSON.stringify(publicSettings(config))).not.toContain('secret');
  const changed = backendEnv({ ...config, model: 'changed-model', baseUrl: 'https://changed.example/v1', apiKey: 'changed-key' }, { dataDir: '/user' }, 'postgres://private', 1234);
  expect(changed.MODEL).toBe('openai-compat/changed-model'); expect(changed.OPENAI_COMPAT_API_KEY).toBe('changed-key');
  expect(changed.FALLBACK_MODEL).toBe(source.FALLBACK_MODEL);
});
it('fails the private build when the website profile is missing, instead of silently shipping an unconfigured app', () => {
  expect(() => createBootstrap({})).toThrow('网站版');
  expect(() => configFromBootstrap({ version: 2 })).toThrow('版本');
});
it('imports the website profile automatically on first launch and preserves encrypted user settings on upgrade', async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { loadOrBootstrapConfig } = await import('../../desktop/bootstrap.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'assistant-auto-profile-'));
  const path = join(dir, 'private-bundle.json');
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value).map(byte => byte ^ 0x5a),
    decryptString: value => Buffer.from(value).map(byte => byte ^ 0x5a).toString(),
  };
  try {
    await writeFile(path, JSON.stringify(createBootstrap({ MODEL: 'openai-compat/website-model', OPENAI_COMPAT_BASE_URL: 'https://example.com/v1', OPENAI_COMPAT_API_KEY: 'website-secret', ADMIN_USERNAME: 'website_operator', ADMIN_PASSWORD: 'long-website-admin-password' })));
    const first = await loadOrBootstrapConfig(dir, path, storage);
    expect(first.apiKey).toBe('website-secret');
    expect((await readFile(join(dir, 'settings.enc'))).includes(Buffer.from('website-secret'))).toBe(false);
    await writeFile(path, 'invalid upgrade bundle should not overwrite existing settings');
    expect(await loadOrBootstrapConfig(dir, path, storage)).toEqual(first);
    await writeFile(join(dir, 'settings.enc'), 'corrupted');
    await expect(loadOrBootstrapConfig(dir, path, storage)).rejects.toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
it('reports a missing bootstrap instead of displaying an empty, disabled start screen', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { loadOrBootstrapConfig } = await import('../../desktop/bootstrap.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'assistant-missing-profile-'));
  try {
    await expect(loadOrBootstrapConfig(dir, join(dir, 'missing.json'), {})).rejects.toThrow('未找到网站版预置配置');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
