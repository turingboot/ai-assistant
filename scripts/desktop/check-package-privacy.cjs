const { readdir } = require('node:fs/promises');
const { join } = require('node:path');

// Reject stale output from older builds that embedded the website's credentials.
module.exports = async function assertNoPrivateConfig(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === 'bootstrap.json' || entry.name === '.env' || entry.name.startsWith('.env.') || entry.name.startsWith('settings.enc')) {
      throw new Error(`Refusing to package private configuration: ${entry.name}. Run desktop:prepare again; enter credentials only after installation.`);
    }
    if (entry.isDirectory() && entry.name !== 'node_modules') await assertNoPrivateConfig(join(directory, entry.name));
  }
};
