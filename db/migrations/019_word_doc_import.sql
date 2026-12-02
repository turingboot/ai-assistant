ALTER TABLE knowledge_document_analysis DROP CONSTRAINT IF EXISTS knowledge_document_analysis_source_type_check;
ALTER TABLE knowledge_document_analysis ADD CONSTRAINT knowledge_document_analysis_source_type_check
  CHECK (source_type IN ('native_pdf','ocr_pdf','baidu_ocr_pdf','doc','docx','text','manual'));
