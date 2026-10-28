import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { stopChild } from '../../desktop/process.mjs';
it('asks a running child to shut down over IPC before resorting to termination', async () => {
  const child = spawn(process.execPath, ['-e', "process.on('message',m=>{if(m.type==='shutdown')process.exit(0)});process.send('ready');setInterval(()=>{},1000)"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  await once(child, 'message');
  await stopChild(child);
  expect(child.exitCode).toBe(0); expect(child.signalCode).toBeNull();
  await stopChild(child);
});
