// Only portable application settings; local ports, DB addresses, filesystem paths,
// WhatsApp sessions, NODE_OPTIONS and reset flags must never leave the build machine.
export const PORTABLE_ENV_KEYS = [
  'MODEL', 'FALLBACK_MODEL', 'SHOP_NAME', 'ADMIN_USERNAME', 'ADMIN_PASSWORD',
  'OPENAI_COMPAT_PROVIDER_ID', 'OPENAI_COMPAT_BASE_URL', 'OPENAI_COMPAT_API_KEY',
  'OPENAI_COMPAT_CONTEXT_WINDOW', 'OPENAI_COMPAT_MAX_TOKENS', 'OPENAI_COMPAT_REASONING',
  'OPENAI_COMPAT_COST_INPUT', 'OPENAI_COMPAT_COST_OUTPUT',
  'EMBEDDING_API_URL', 'EMBEDDING_API_KEY', 'EMBEDDING_MODEL', 'EMBEDDING_DIMENSION',
  'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
  'TAVILY_API_KEY', 'BAIDU_OCR_API_KEY', 'BAIDU_OCR_SECRET_KEY', 'BAIDU_OCR_TIMEOUT_MS',
];
export function portableEnv(env) {
  return Object.fromEntries(PORTABLE_ENV_KEYS.filter(key => typeof env?.[key] === 'string' && env[key] !== '').map(key => [key, env[key]]));
}
