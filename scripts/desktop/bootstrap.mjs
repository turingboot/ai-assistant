import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { createBootstrap } from '../../desktop/bootstrap.mjs';

export async function prepareBootstrap(root, output) {
  let source = process.env.DESKTOP_BOOTSTRAP_ENV;
  if (!source) {
    try { source = await readFile(join(root, '.env'), 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      throw new Error('缺少网站版配置：本地使用 .env；Windows 构建使用 DESKTOP_BOOTSTRAP_ENV secret。不会生成需要用户手填参数的包。');
    }
  }
  const bootstrap = createBootstrap(parseEnv(source));
  await writeFile(join(output, 'bootstrap.json'), JSON.stringify(bootstrap), { mode: 0o600 });
  console.log('Prepared private website configuration (secrets omitted from build output).');
}
