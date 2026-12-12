import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

// Never accept dependencies resolved from a development checkout's ancestors.
export async function assertBackendDependencies(backendDir) {
  const manifest = JSON.parse(await readFile(join(backendDir, 'package.json'), 'utf8'));
  const moduleRoot = await realpath(join(backendDir, 'node_modules')).catch(() => undefined);
  const packages = Object.keys(manifest.dependencies || {});
  const results = await Promise.all(packages.map(async name => {
    try {
      if (!moduleRoot) throw new Error('Missing node_modules');
      const file = await realpath(join(backendDir, 'node_modules', name, 'package.json'));
      const local = relative(moduleRoot, file);
      if (isAbsolute(local) || local === '..' || local.startsWith(`..${sep}`)) throw new Error('External dependency');
      const dependency = JSON.parse(await readFile(file, 'utf8'));
      if (dependency.name !== name) throw new Error('Incorrect dependency');
    } catch { return name; }
  }));
  const missing = results.filter(Boolean);
  if (missing.length) throw new Error(`后台运行依赖缺失：${missing.join(', ')}。请安装完整的新版安装包；现有数据和配置会保留。`);
}
