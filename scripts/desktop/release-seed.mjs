// scripts/export-local-seed.ts emits one labeled block per table. Values in an
// INSERT can span many lines, so omit whole blocks, including their sequences.
const tables = new Set([
  'products', 'product_aliases', 'product_vectors', 'faqs', 'faq_vectors', 'settings',
  'knowledge_documents', 'knowledge_document_analysis', 'knowledge_document_facts',
  'knowledge_chunks', 'knowledge_chunk_tags', 'knowledge_chunk_terms', 'knowledge_chunk_vectors',
  'knowledge_vector_config', 'knowledge_index_queue', 'price_rule_versions', 'price_rules',
  'price_source_pdfs', 'price_versions', 'price_version_items', 'current_price_items',
]);
const localPath = /\/Users\/|\/home\/|[a-z]:[\\/]+Users[\\/]+/i;
const contact = /[\w.%+-]+@[\w.-]+\.[a-z]{2,}|(?:^|\D)1[3-9]\d{9}(?!\d)/i;

export function checkReleaseSeed(sql) {
  if (!/^INSERT INTO public\."products" /m.test(sql)) throw new Error('Missing desktop catalog');
  for (const match of sql.matchAll(/^\s*(?:INSERT\s+INTO|COPY)\s+(\S+)/gim)) {
    const table = /^public\."(\w+)"$/.exec(match[1])?.[1];
    if (!tables.has(table)) throw new Error('Unexpected table in desktop seed');
  }
  if (localPath.test(sql) || contact.test(sql)) {
    throw new Error('Desktop seed contains a possible contact or local user path. Review before publishing.');
  }
}

export function releaseSeed(sql) {
  const output = ['SET statement_timeout = 0;', 'SET search_path = public;', ''];
  let table;
  for (let line of sql.split(/\r?\n/)) {
    const header = /^-- (\w+): \d+ rows$/.exec(line);
    if (header) table = header[1];
    if (line.startsWith('SELECT setval(')) {
      table = undefined;
      const sequenceTable = /FROM public\."(\w+)"/.exec(line)?.[1];
      if (tables.has(sequenceTable)) output.push(line);
      continue;
    }
    if (!tables.has(table)) continue;
    if (table === 'price_source_pdfs' && line.startsWith('INSERT INTO')) {
      // IDs are referenced by the live price list. Source filenames and paths
      // belong to the machine that imported the PDFs, which are not distributed.
      const fields = /(VALUES \('(\d+)', )'(?:''|[^'])*', '(?:''|[^'])*', /;
      if (!fields.test(line)) throw new Error('Unexpected price source format');
      line = line.replace(fields, (_, prefix, id) => prefix + "'catalog-" + id + ".pdf', 'catalog-" + id + ".pdf', ");
    }
    if (table === 'price_version_items' && localPath.test(line)) {
      // Keep public test report links. A local file URL is unusable on another PC.
      line = line.replace(/'(?:''|[^'])*'/g, value => localPath.test(value) ? 'NULL' : value);
    }
    output.push(line);
  }
  const result = output.join('\n') + '\n';
  checkReleaseSeed(result);
  return result;
}
