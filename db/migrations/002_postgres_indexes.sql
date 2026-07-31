-- Missing indexes present in the SQLite schema that weren't included
-- in 001_postgres.sql. All are auxiliary query-performance indexes.
CREATE INDEX IF NOT EXISTS idx_price_rule_versions_current ON price_rule_versions(product_id, status, effective_at);
CREATE INDEX IF NOT EXISTS idx_escalations_status ON escalations(status, created_at);
CREATE INDEX IF NOT EXISTS idx_product_aliases_alias ON product_aliases(alias);
CREATE INDEX IF NOT EXISTS idx_knowledge_document_links_lookup ON knowledge_document_links(document_id, product_code, product_name, specification, status);
CREATE INDEX IF NOT EXISTS idx_price_review_candidates_batch ON price_review_candidates(batch_id);
