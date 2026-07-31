-- Product vectors are deliberately separate from knowledge vectors. A semantic
-- match identifies catalog candidates only; pricing remains in price_rules.
CREATE TABLE IF NOT EXISTS product_vectors (
  product_id bigint PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  embedding vector NOT NULL
);

ALTER TABLE knowledge_document_analysis DROP CONSTRAINT IF EXISTS knowledge_document_analysis_source_type_check;
ALTER TABLE knowledge_document_analysis ADD CONSTRAINT knowledge_document_analysis_source_type_check
  CHECK (source_type IN ('native_pdf','ocr_pdf','baidu_ocr_pdf','docx','text','manual'));
