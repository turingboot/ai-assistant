const phases = {
  stopped: '已停止', starting: '启动中', running: '运行中', stopping: '停止中',
  failed: '异常', unknown: '待确认',
};
const connections = {
  stopped: '未连接', starting: '准备中', qr_required: '等待扫码', authenticated: '同步中',
  initializing: '初始化中', connected: '已连接', disconnected: '已断开',
  auth_failure: '登录失败', failed: '连接失败', unknown: '状态未知',
};
const label = (names, key) => Object.hasOwn(names, key) ? names[key] : names.unknown;

// Keep notifications and clipboard diagnostics independent of raw errors, paths and settings.
export function serviceDisplay({ phase, database, whatsapp }, configured) {
  const backend = label(phases, phase);
  const connection = label(connections, whatsapp);
  const display = { backend, database: label(phases, database), connection };
  switch (phase) {
    case 'stopped':
      return { ...display, title: configured ? '等待启动' : '请先配置 AI' };
    case 'starting':
      return { ...display, title: '正在启动客服服务' };
    case 'importing':
      return { ...display, title: '正在导入资料包', backend: phases.stopped };
    case 'stopping':
      return { ...display, title: '正在停止服务' };
    case 'failed':
      return {
        ...display, title: configured ? '客服服务异常' : '无法读取本机配置',
        alert: '请打开控制台查看原因和处理方法。',
      };
    default:
      switch (whatsapp) {
        case 'connected':
          return { ...display, title: 'WhatsApp 已连接' };
        case 'qr_required':
          return { ...display, title: '等待扫码登录', alert: '请用手机扫描 WhatsApp 窗口中的二维码。' };
        case 'starting': case 'initializing': case 'authenticated':
          return { ...display, title: '正在连接 WhatsApp' };
        case 'unknown':
          return { ...display, title: '暂时无法确认连接状态', alert: '连续多次未能读取状态，请打开控制台检查。', recovery: true };
        default:
          return { ...display, title: `WhatsApp ${connection}`, alert: '请打开控制台检查连接，必要时重启服务。', recovery: true };
      }
  }
}

export function diagnostics(state) {
  const { display } = state;
  return [
    `AI Assistant v${state.version} · ${process.platform} ${process.arch}`,
    new Date().toISOString(),
    display.title,
    `本地数据库 · ${display.database}`,
    `客服后台 · ${display.backend}`,
    `WhatsApp · ${display.connection}`,
    `AI 配置 · ${state.configured ? '已保存' : '未载入'}`,
  ].join('\n');
}
