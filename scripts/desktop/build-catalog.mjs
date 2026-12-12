import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { verifyCatalog } from '../../src/domain/postgres/catalogImport.ts';
import { releaseSeed } from './release-seed.mjs';

// Deliberately outside the desktop backend, vendor and public release directories.
const root = fileURLToPath(new URL('../../', import.meta.url));
const { version } = JSON.parse(await readFile(join(root, 'desktop/package.json'), 'utf8'));
const sql = releaseSeed(await readFile(join(root, 'db/seed-data.sql'), 'utf8'));
const archive = gzipSync(sql, { level: 9 });
verifyCatalog(archive);
const dir = join(root, 'dist/catalog');
await mkdir(dir, { recursive: true });
const output = join(dir, 'AI-Assistant-' + version + '.aicatalog');
await writeFile(output, archive, { mode: 0o600 });
console.log(output, archive.length, createHash('sha256').update(archive).digest('hex'));
