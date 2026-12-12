import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { run, stopChild } from '../../desktop/process.mjs';

it('asks a running child to shut down over IPC before resorting to termination', async () => {
  const child = spawn(process.execPath, ['-e', "process.on('message',m=>{if(m.type==='shutdown')process.exit(0)});process.send('ready');setInterval(()=>{},1000)"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  await once(child, 'message');
  await stopChild(child);
  expect(child.exitCode).toBe(0); expect(child.signalCode).toBeNull();
  await stopChild(child);
});

it('returns when a launcher exits even if a daemon retains its output pipes', async () => {
  const program = `
    const { spawn } = require('node:child_process');
    const daemon = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: ['ignore', 1, 2] });
    daemon.unref();
    console.log('daemon started');
  `;
  const started = performance.now();
  expect(await run(process.execPath, ['-e', program])).toContain('daemon started');
  expect(performance.now() - started).toBeLessThan(2000);
});

it('aborts an upgrade shutdown if the backend reports that it failed to close cleanly', async () => {
  const child = spawn(process.execPath, ['-e', "process.on('message', () => process.exit(1)); process.send('ready');"], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  await once(child, 'message');
  await expect(stopChild(child, { requireGraceful: true })).rejects.toThrow('后台未正常关闭');
});

it('reports failed and timed-out child processes', async () => {
  await expect(run(process.execPath, ['-e', 'console.error("startup failed"); process.exit(2)'])).rejects.toThrow('startup failed');
  await expect(run(process.execPath, ['-e', 'process.exit(3)'])).rejects.toMatchObject({ exitCode: 3 });
  await expect(run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 100 })).rejects.toThrow('子进程退出');
});
