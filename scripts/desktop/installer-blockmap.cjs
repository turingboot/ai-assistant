// Bundle just the same content-defined chunker electron-builder uses for NSIS.
// Run it with the packaged Node binary, off Electron's main thread.
const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap');
const [, , installer, output] = process.argv;
// Without an output file buildBlockMap would append the index to the original.
if (!installer || !output || installer === output) throw new Error('Expected an installer and a separate block map path');
buildBlockMap(installer, 'gzip', output).catch(() => { process.exitCode = 1; });
