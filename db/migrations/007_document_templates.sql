-- 单据模板,以及把事实表上两处医药词汇打开。
--
-- 「上传单据 → 抽取字段 → 人工确认 → 客服只能引用已确认的事实」这条链路本身
-- 与品类无关,但实现把医药写死在两个地方:
--   * knowledge_document_facts.fact_type 的 CHECK 只认 product/quality_report/
--     quality_result/document_note
--   * batch_no 是一个写死的二级标识列 —— 医药商品有批号,服装有色码尺码,
--     食品有生产日期,同一个位置装不同的东西
--
-- 注意这里**没有**把 fact_type 改名成 template_key:它是「事实类别」而不是
-- 「单据类型」。quality_report(报告表头字段)与 quality_result(检测结果)同出自
-- COA 一种单据,合并会丢掉 lookup_verified_fact 依赖的这个区分。所以保留列名,
-- 只去掉 CHECK,可用类别改由模板声明。

CREATE TABLE IF NOT EXISTS document_templates (
  key         text PRIMARY KEY,
  label       text NOT NULL,
  -- 标题/正文命中词,用于识别一份上传的单据属于哪个模板
  match_hints text[] NOT NULL DEFAULT '{}',
  -- 'builtin:coa' 走内置解析器;'llm' 按 fields 让模型抽,一律落 needs_review
  extractor   text NOT NULL,
  -- 该模板会产出哪些事实类别,填进 knowledge_document_facts.fact_type
  fact_types  text[] NOT NULL DEFAULT '{}',
  -- [{key,label,required,scopeDims}] —— extractor='llm' 时的抽取目标
  fields      jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at  bigint NOT NULL,
  updated_at  bigint NOT NULL
);

-- 内置模板:与现有解析器一一对应,使医药商家迁移后行为不变。
INSERT INTO document_templates (key, label, match_hints, extractor, fact_types, fields, created_at, updated_at)
VALUES
  ('catalog', '产品目录', ARRAY['catalog','产品目录','价格表'], 'builtin:catalog',
   ARRAY['product'], '[]'::jsonb,
   (extract(epoch from now()) * 1000)::bigint, (extract(epoch from now()) * 1000)::bigint),
  ('coa', '质检报告 (COA)', ARRAY['certificate of analysis','coa','质检报告','检验报告'], 'builtin:coa',
   ARRAY['quality_report','quality_result'], '[]'::jsonb,
   (extract(epoch from now()) * 1000)::bigint, (extract(epoch from now()) * 1000)::bigint),
  ('hplc', 'HPLC 图谱', ARRAY['hplc','高效液相'], 'builtin:coa',
   ARRAY['quality_report','quality_result'], '[]'::jsonb,
   (extract(epoch from now()) * 1000)::bigint, (extract(epoch from now()) * 1000)::bigint),
  ('general', '一般资料', ARRAY[]::text[], 'builtin:none',
   ARRAY['document_note'], '[]'::jsonb,
   (extract(epoch from now()) * 1000)::bigint, (extract(epoch from now()) * 1000)::bigint)
ON CONFLICT (key) DO NOTHING;

-- 打开事实类别词表。取值改由 document_templates.fact_types 约束(应用层校验),
-- 不下沉为外键:模板删掉不该让历史事实级联消失。
ALTER TABLE knowledge_document_facts DROP CONSTRAINT IF EXISTS knowledge_document_facts_fact_type_check;

-- 打开单据类型词表,取值即 document_templates.key。
ALTER TABLE knowledge_document_analysis DROP CONSTRAINT IF EXISTS knowledge_document_analysis_document_type_check;

-- batch_no → scope。加列、回填、删列在同一个迁移里完成;applyPostgresMigrations
-- 把每个文件跑在一个事务里,失败会整体回滚(PostgreSQL 的 DDL 是事务性的)。
ALTER TABLE knowledge_document_facts ADD COLUMN IF NOT EXISTS scope jsonb NOT NULL DEFAULT '{}'::jsonb;
UPDATE knowledge_document_facts
   SET scope = jsonb_build_object('batch', batch_no)
 WHERE batch_no IS NOT NULL AND btrim(batch_no) <> '';
ALTER TABLE knowledge_document_facts DROP COLUMN IF EXISTS batch_no;

DROP INDEX IF EXISTS idx_knowledge_document_facts_lookup;
CREATE INDEX IF NOT EXISTS idx_knowledge_document_facts_lookup
  ON knowledge_document_facts (product_code, product_name, fact_type, status);
CREATE INDEX IF NOT EXISTS idx_knowledge_document_facts_scope
  ON knowledge_document_facts USING gin (scope jsonb_path_ops);
