import { expect, it } from 'vitest';
import { run } from '../../desktop/process.mjs';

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

it('reports failed and timed-out child processes', async () => {
  await expect(run(process.execPath, ['-e', 'console.error("startup failed"); process.exit(2)'])).rejects.toThrow('startup failed');
  await expect(run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 100 })).rejects.toThrow('子进程退出');
});
