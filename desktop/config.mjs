import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { portableEnv } from './profile-env.mjs';
import { validateUpdateFeedUrl } from './updater.mjs';

export function validateSettings(input) {
  if (!input || typeof input !== 'object') throw new Error('请填写模型配置');
  const text = (key, max) => {
    if (typeof input[key] !== 'string' || input[key].length > max) throw new Error(`${key} 格式不正确`);
    return input[key].trim();
  };
  const baseUrl = text('baseUrl', 2048).replace(/\/+$/, '');
  let url;
  try { url = new URL(baseUrl); } catch { throw new Error('请填写完整的 API 地址，例如 https://api.example.com/v1'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('API 地址只支持 HTTP/HTTPS，请将密钥填在单独的输入框');
  }
  const model = text('model', 200);
  if (!model || /[\r\n\0]/.test(model)) throw new Error('请填写服务商提供的模型名称');
  return {
    baseUrl, model, apiKey: text('apiKey', 8192), shopName: text('shopName', 100) || '本店',
    autoStart: input.autoStart === true, updateUrl: validateUpdateFeedUrl(input.updateUrl),
  };
}

export function newConfig(settings) {
  return {
    version: 1, ...settings,
    dbPassword: randomBytes(32).toString('hex'),
    verifyToken: randomBytes(32).toString('hex'),
    adminUsername: `operator_${randomBytes(5).toString('hex')}`,
    adminPassword: randomBytes(24).toString('hex'),
  };
}

// Electron safeStorage uses the current Windows user's DPAPI. Never fall back to plaintext.
export async function readConfig(dataDir, secureStorage) {
  let value;
  try { value = await readFile(join(dataDir, 'settings.enc')); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  if (!secureStorage.isEncryptionAvailable()) throw new Error('系统凭据存储不可用，无法解密设置');
  const config = JSON.parse(secureStorage.decryptString(value));
  if (config.version !== 1 || !config.dbPassword || !config.adminPassword || !config.adminUsername) {
    throw new Error('设置文件版本不支持或已损坏；请保留数据目录并联系维护人员');
  }
  return config;
}

export async function saveConfig(dataDir, config, secureStorage) {
  if (!secureStorage.isEncryptionAvailable()) throw new Error('系统凭据存储不可用，未保存任何密钥');
  await mkdir(dataDir, { recursive: true });
  const temporary = join(dataDir, 'settings.enc.tmp');
  await writeFile(temporary, secureStorage.encryptString(JSON.stringify(config)), { mode: 0o600 });
  await rename(temporary, join(dataDir, 'settings.enc'));
}

export function publicSettings(config) {
  return config ? {
    baseUrl: config.baseUrl, model: config.model, shopName: config.shopName,
    autoStart: config.autoStart, hasApiKey: !!config.apiKey, updateUrl: config.updateUrl || '',
  } : undefined;
}

export function backendEnv(config, paths, databaseUrl, port, inherited = process.env) {
  // Do not inherit .env / model / FORCE_SEED settings from the developer's shell.
  const allowed = ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'LANG'];
  return {
    ...Object.fromEntries(allowed.filter(key => inherited[key] !== undefined).map(key => [key, inherited[key]])),
    ...portableEnv(config.runtimeEnv),
    NODE_ENV: 'production', DOTENV_CONFIG_PATH: join(paths.dataDir, 'unused.env'),
    PI_CODING_AGENT_DIR: join(paths.dataDir, 'data', 'pi'),
    PORT: String(port), HOST: '127.0.0.1', DATABASE_URL: databaseUrl,
    APP_RESOURCE_DIR: paths.backendDir, FORCE_SEED: '0',
    PRICE_PDF_STORAGE_DIR: join(paths.dataDir, 'data', 'price-pdfs'),
    MODEL: `${config.providerId || 'openai-compat'}/${config.model}`,
    FALLBACK_MODEL: config.runtimeEnv?.FALLBACK_MODEL || '',
    OPENAI_COMPAT_BASE_URL: config.baseUrl, OPENAI_COMPAT_API_KEY: config.apiKey,
    SHOP_NAME: config.shopName, ADMIN_USERNAME: config.adminUsername, ADMIN_PASSWORD: config.adminPassword,
    WHATSAPP_VERIFY_TOKEN: config.verifyToken, EVOLUTION_ENABLED: 'false',
    WHATSAPP_WEB_ENABLED: 'true', WHATSAPP_WEB_ACCOUNT_ID: 'desktop',
    WHATSAPP_WEB_HEADLESS: 'false', WHATSAPP_WEB_EXECUTABLE_PATH: paths.chrome,
  };
}
