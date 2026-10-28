import { spawn } from 'node:child_process';
import { createServer } from 'node:net';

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
    child.stdout.on('data', data => { stdout = (stdout + data).slice(-16000); });
    child.stderr.on('data', data => { stderr = (stderr + data).slice(-16000); });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve(stdout) : reject(new Error(`子进程退出 (${code}): ${stderr || stdout}`)));
  });
}

export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function stopChild(child) {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise(resolve => child.once('close', resolve));
  if (child.connected) child.send({ type: 'shutdown' }, () => {});
  else child.kill('SIGTERM');
  let timer;
  await Promise.race([closed, new Promise(resolve => { timer = setTimeout(resolve, 15000); })]);
  clearTimeout(timer);
  if (child.exitCode === null && child.signalCode === null) {
    if (process.platform === 'win32') await run('taskkill.exe', ['/PID', String(child.pid), '/T', '/F']).catch(() => {});
    else child.kill('SIGKILL');
    await closed;
  }
}
