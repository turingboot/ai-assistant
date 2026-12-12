import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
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

export function mergeSettings(config, input) {
  const settings = validateSettings(input);
  const clear = input.clearApiKey === true;
  if (clear && settings.apiKey) throw new Error('不能同时填写新密钥和清除已保存的密钥');
  if (!config) return newConfig(settings);

  const reuseKey = !settings.apiKey && !clear && !!config.apiKey;
  if (reuseKey && URL.parse(config.baseUrl)?.origin !== new URL(settings.baseUrl).origin) {
    throw new Error('API 地址的协议、主机或端口已更改，请输入新密钥或勾选清除已保存的密钥');
  }
  const next = { ...config, ...settings, apiKey: reuseKey ? config.apiKey : settings.apiKey };
  // Older preconfigured installations kept a second copy in the portable profile.
  if (!reuseKey && config.runtimeEnv?.OPENAI_COMPAT_API_KEY) {
    next.runtimeEnv = { ...config.runtimeEnv };
    delete next.runtimeEnv.OPENAI_COMPAT_API_KEY;
  }
  return next;
}

// Electron safeStorage uses the current Windows user's DPAPI. Never fall back to plaintext.
export async function readConfig(dataDir, secureStorage) {
  let value;
  try { value = await readFile(join(dataDir, 'settings.enc')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // First-run setup generates a new password that cannot open an existing cluster.
    try { await stat(join(dataDir, 'postgres', 'PG_VERSION')); }
    catch (dbError) { if (dbError.code === 'ENOENT') return undefined; throw dbError; }
    throw new Error('检测到已有数据库，但缺少设置文件。请在同一台电脑上使用同一 Windows 用户，从备份恢复原 settings.enc 后重启应用。');
  }
  if (!secureStorage.isEncryptionAvailable()) throw new Error('系统凭据存储不可用，无法解密设置');
  let config;
  try { config = JSON.parse(secureStorage.decryptString(value)); }
  catch {
    // Parser and OS errors can include fragments of the decrypted settings.
    throw new Error('设置文件无法解密或已损坏，请保留数据目录并联系维护人员');
  }
  if (config?.version !== 1 || !config.dbPassword || !config.adminPassword || !config.adminUsername) {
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
