import { readFile } from 'node:fs/promises';
import { newConfig, readConfig, saveConfig, validateSettings } from './config.mjs';

import { portableEnv } from './profile-env.mjs';

export function createBootstrap(env) {
  const selected = portableEnv(env);
  if (!selected.MODEL || !selected.OPENAI_COMPAT_BASE_URL) throw new Error('预配置包需要网站版的 MODEL 和 OPENAI_COMPAT_BASE_URL');
  const providerId = selected.OPENAI_COMPAT_PROVIDER_ID || 'openai-compat';
  const model = selected.MODEL.startsWith(`${providerId}/`) ? selected.MODEL.slice(providerId.length + 1) : selected.MODEL;
  if (selected.MODEL.includes('/') && !selected.MODEL.startsWith(`${providerId}/`)) throw new Error('当前预配置包需要网站版的 OpenAI 兼容主模型配置');
  validateSettings({ model, baseUrl: selected.OPENAI_COMPAT_BASE_URL, apiKey: selected.OPENAI_COMPAT_API_KEY || '', shopName: selected.SHOP_NAME || '本店', autoStart: false });
  if (!selected.ADMIN_USERNAME || !selected.ADMIN_PASSWORD) throw new Error('预配置包缺少网站版的后台账号密码');
  return { version: 1, env: selected };
}
export function configFromBootstrap(bootstrap) {
  if (bootstrap?.version !== 1) throw new Error('预置配置版本不支持');
  const { env } = createBootstrap(bootstrap.env);
  const providerId = env.OPENAI_COMPAT_PROVIDER_ID || 'openai-compat';
  const config = newConfig(validateSettings({
    baseUrl: env.OPENAI_COMPAT_BASE_URL,
    model: env.MODEL.startsWith(`${providerId}/`) ? env.MODEL.slice(providerId.length + 1) : env.MODEL,
    apiKey: env.OPENAI_COMPAT_API_KEY || '', shopName: env.SHOP_NAME || '本店', autoStart: false,
  }));
  return { ...config, providerId, runtimeEnv: env, adminUsername: env.ADMIN_USERNAME, adminPassword: env.ADMIN_PASSWORD };
}

export async function loadOrBootstrapConfig(dataDir, bootstrapPath, secureStorage) {
  const existing = await readConfig(dataDir, secureStorage);
  if (existing) return existing;
  let bootstrap;
  try { bootstrap = JSON.parse(await readFile(bootstrapPath, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') throw new Error('未找到网站版预置配置，请重新构建或安装应用；开发时请使用 npm run desktop:dev');
    throw error;
  }
  const config = configFromBootstrap(bootstrap);
  await saveConfig(dataDir, config, secureStorage);
  return config;
}
