const { readdir } = require('node:fs/promises');
const { join, relative, sep } = require('node:path');

// Inspect both the prepared directories and electron-builder's actual output.
module.exports = async function assertNoPrivateConfig(directory, { vendor = false } = {}) {
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const file = relative(directory, join(entry.parentPath, entry.name)).split(sep).join('/').toLowerCase();
    const name = entry.name.toLowerCase();
    // Some dependencies ship .env.example, which the resource filters exclude.
    if (!file.startsWith('node_modules/') && (name === 'bootstrap.json' || name === '.env' || name.startsWith('.env.') || name.startsWith('settings.enc'))) {
      throw new Error(`Refusing to package private configuration: ${name}. Run desktop:prepare again; enter credentials only after installation.`);
    }
    // PostgreSQL's system SQL (including extension definitions) is required for initdb.
    const systemSql = vendor ? file.startsWith('pgsql/share/') : /^db\/migrations\/\d+_[^/]+\.sql$/.test(file);
    if (name.endsWith('.aicatalog') || /^load-seed\.[cm]?[jt]s$/.test(name) || name === 'seed-data.sql'
      || (!systemSql && /\.sql(?:\.(?:gz|zip|bz2|xz|zst))?$/.test(name))) {
      throw new Error(`Refusing to package business data or an automatic seed loader: ${name}. Run desktop:prepare again.`);
    }
  }
};
