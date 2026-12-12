import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { basename } from 'node:path';

export function availablePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

export function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    let settled = false, drainTimer;
    const finish = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(drainTimer);
      child.stdout.destroy(); child.stderr.destroy();
      if (error) reject(error);
      else if (code === 0) resolve(stdout);
      else {
        const failure = new Error(`${basename(command)} 子进程退出 (${code}): ${stderr || stdout}`);
        if (Number.isInteger(code)) failure.exitCode = code;
        reject(failure);
      }
    };
    child.stdout.on('data', data => { stdout = (stdout + data).slice(-16000); });
    child.stderr.on('data', data => { stderr = (stderr + data).slice(-16000); });
    child.once('error', error => finish(undefined, error));
    child.once('close', code => finish(code));
    // Windows pg_ctl can exit while the server retains inherited pipe handles.
    // Allow buffered output to drain, but do not wait for the server to stop.
    child.once('exit', code => { if (!settled) drainTimer = setTimeout(() => finish(code), 100); });
  });
}

export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function stopChild(child, { requireGraceful = false } = {}) {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (requireGraceful && !child.connected) throw new Error('后台控制连接已关闭，请先退出并重新启动服务');
  let onClose;
  const closed = new Promise(resolve => { onClose = resolve; child.once('close', onClose); });
  if (child.connected) child.send({ type: 'shutdown' }, () => {});
  else child.kill('SIGTERM');
  let timer;
  await Promise.race([closed, new Promise(resolve => { timer = setTimeout(resolve, 15000); })]);
  clearTimeout(timer);
  if (child.exitCode === null && child.signalCode === null) {
    if (requireGraceful) {
      child.off('close', onClose);
      throw new Error('后台未能及时关闭 WhatsApp 和数据库连接，请稍后重试');
    }
    if (process.platform === 'win32') await run('taskkill.exe', ['/PID', String(child.pid), '/T', '/F']).catch(() => {});
    else child.kill('SIGKILL');
    await closed;
  }
  if (requireGraceful && child.exitCode !== 0) throw new Error('后台未正常关闭，请查看日志');
}
