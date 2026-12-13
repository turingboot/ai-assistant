import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { importCatalog, verifyCatalog } from '../../src/domain/postgres/catalogImport.ts';
import { expect, it } from 'vitest';
import { checkReleaseSeed, releaseSeed } from '../../scripts/desktop/release-seed.mjs';

const product = `-- products: 1 rows
INSERT INTO public."products" ("id", "name") VALUES ('1', 'sample');
`;

it('drops multiline histories, unrecognized tables and private sequence entries', () => {
  const sql = releaseSeed(`-- messages: 1 rows
INSERT INTO public."messages" ("text") VALUES ('private
customer text');

${product}
-- future_history: 1 rows
INSERT INTO public."future_history" ("id") VALUES ('private');

SELECT setval('public.messages_id_seq', (SELECT MAX("id") FROM public."messages"));
SELECT setval('public.products_id_seq', (SELECT MAX("id") FROM public."products"));
`);
  expect(sql).toContain(product);
  expect(sql).toContain('products_id_seq');
  expect(sql).not.toMatch(/messages|customer|private|future_history/);
});

it('preserves price references and public reports without importing local paths', () => {
  const sql = releaseSeed(`${product}
-- price_source_pdfs: 1 rows
INSERT INTO public."price_source_pdfs" ("id", "original_filename", "storage_path", "sha256") VALUES ('42', 'source''s.pdf', '/Users/owner/raw.pdf', 'digest');
-- price_version_items: 1 rows
INSERT INTO public."price_version_items" ("id", "source_pdf_id", "test_report_url") VALUES ('7', '42', 'file:///Users/owner/raw.pdf');
INSERT INTO public."price_version_items" ("id", "source_pdf_id", "test_report_url") VALUES ('8', '42', 'https://example.org/report');
`);
  expect(sql).toContain("'42', 'catalog-42.pdf', 'catalog-42.pdf', 'digest'");
  expect(sql).toContain("'7', '42', NULL");
  expect(sql).toContain('https://example.org/report');
  expect(sql).not.toMatch(/owner|raw\.pdf/);
});

it.each([
  'INSERT INTO public."messages" ("id") VALUES (1);',
  'COPY public.escalations FROM stdin;',
  'person@example.com',
  'C:\\Users\\owner\\file',
  '13800000000',
])('rejects residual operational data in the final packaged seed (%s)', value => {
  expect(() => checkReleaseSeed(product + value)).toThrow();
});

it('fails closed on an unknown seed format', () => {
  expect(() => releaseSeed('INSERT INTO public.products DEFAULT VALUES;')).toThrow('Missing desktop catalog');
});

it('retains catalog data only in the optional package and verifies the exact approved contents', async () => {
  const raw = await readFile(new URL('../../db/seed-data.sql', import.meta.url), 'utf8');
  const sql = releaseSeed(raw);
  for (const table of ['products', 'current_price_items', 'knowledge_documents', 'knowledge_chunks', 'faqs']) {
    const marker = 'INSERT INTO public."' + table + '"';
    const rows = raw.split(marker).length - 1;
    expect(rows).toBeGreaterThan(0);
    expect(sql.split(marker).length - 1).toBe(rows);
  }
  expect(/public\."(?:messages|escalations|import_logs|product_description_task_items|price_review_batches|settings|knowledge_vector_config|knowledge_index_queue)"/.test(sql)).toBe(false);
  const archive = gzipSync(sql);
  expect(verifyCatalog(archive).equals(Buffer.from(sql))).toBe(true);
});

it('skips an occupied catalog without executing the archive or reporting a failure', async () => {
  const raw = await readFile(new URL('../../db/seed-data.sql', import.meta.url), 'utf8');
  const archive = gzipSync(releaseSeed(raw));
  let locked = false;
  const occupied = {
    withTransaction: fn => fn({ query: async query => {
      if (query.startsWith('LOCK TABLE')) {
        locked = true;
        return { rowCount: null };
      }
      if (query.startsWith('SET LOCAL')) return { rowCount: null };
      if (query.startsWith('SELECT 1 WHERE')) {
        expect(locked).toBe(true);
        return { rowCount: 1 };
      }
      throw new Error('A nonempty catalog must not be modified');
    } }),
  };
  await expect(importCatalog(occupied, archive)).resolves.toEqual({ status: 'skipped' });
});

it('rejects altered, incomplete or untrusted contents before executing database commands', async () => {
  const db = { withTransaction: () => { throw new Error('Unexpected database access'); } };
  for (const file of [Buffer.alloc(0), Buffer.from('invalid'), gzipSync('SELECT 1;'), gzipSync(product)]) {
    await expect(importCatalog(db, file)).rejects.toThrow('资料包无效');
  }
});
