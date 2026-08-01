-- 品类维度注册表。
--
-- 在此之前,「这个品类有哪些描述维度」这件事被写死在三个互不相干的地方:
--   1. src/domain/postgres/products.ts 的剂量正则(mg|ml|iu|mcg|g|vials)
--   2. knowledge_document_facts.batch_no —— 一个写死的二级标识列
--   3. knowledge_chunk_tags.tag_type 的 CHECK 约束(含 cas / batch)
-- 于是换个品类(服装的尺码颜色、五金的螺纹规格)就无处安放。这张表把三处
-- 收敛成一处,由 roles 决定每个维度参与哪条链路。
--
-- 这里灌入的是**医药肽类**的默认维度,目的是让现有商家迁移后行为完全不变;
-- 换品类的商家改这张表即可,不需要改代码。
CREATE TABLE IF NOT EXISTS attribute_defs (
  key         text PRIMARY KEY,
  label       text NOT NULL,
  value_kind  text NOT NULL CHECK (value_kind IN ('pattern','enum','free')),
  -- value_kind='pattern':从客户原话与商品规格里提取记号的正则。
  -- 约定:捕获组拼接后即为记号,所以复数等形态差异要放在捕获组**外**
  -- (例如 (vial)s? 而不是 (vials?)),这样 "10 vials" 与 "10 vial" 归一到同一个记号。
  pattern     text,
  enum_values text[],
  -- 该维度参与哪条链路:
  --   spec       —— 参与 resolveProduct 的 SKU 消歧
  --   fact_scope —— 可作为单据事实的作用域键
  --   tag        —— 可作为知识分块的标签类型
  roles       text[] NOT NULL,
  -- 多个维度在同一段文本上抢同一个片段时的取舍顺序(小的优先)。
  priority    integer NOT NULL DEFAULT 100,
  created_at  bigint NOT NULL,
  updated_at  bigint NOT NULL,
  CONSTRAINT attribute_defs_pattern_present CHECK (value_kind <> 'pattern' OR pattern IS NOT NULL),
  CONSTRAINT attribute_defs_enum_present CHECK (value_kind <> 'enum' OR (enum_values IS NOT NULL AND cardinality(enum_values) > 0))
);

CREATE INDEX IF NOT EXISTS idx_attribute_defs_roles ON attribute_defs USING gin (roles);

-- 医药肽类默认维度。dose 的正则与原 doseTokens 等价:数量 + 单位,复数 s 在
-- 捕获组外,所以 "10 vials" 仍归一为 "10vial"。
INSERT INTO attribute_defs (key, label, value_kind, pattern, enum_values, roles, priority, created_at, updated_at)
VALUES
  ('dose',  '剂量', 'pattern', '(\d+(?:\.\d+)?)\s*(mg|ml|iu|mcg|g|vial)s?\b', NULL, ARRAY['spec','tag'], 10,
   (extract(epoch from now()) * 1000)::bigint, (extract(epoch from now()) * 1000)::bigint),
  ('batch', '批号', 'free', NULL, NULL, ARRAY['fact_scope','tag'], 100,
   (extract(epoch from now()) * 1000)::bigint, (extract(epoch from now()) * 1000)::bigint),
  ('cas',   'CAS 号', 'free', NULL, NULL, ARRAY['tag'], 100,
   (extract(epoch from now()) * 1000)::bigint, (extract(epoch from now()) * 1000)::bigint),
  ('sku',   '货号', 'free', NULL, NULL, ARRAY['tag'], 100,
   (extract(epoch from now()) * 1000)::bigint, (extract(epoch from now()) * 1000)::bigint),
  ('model', '型号', 'free', NULL, NULL, ARRAY['tag'], 100,
   (extract(epoch from now()) * 1000)::bigint, (extract(epoch from now()) * 1000)::bigint),
  ('report','报告', 'free', NULL, NULL, ARRAY['tag'], 100,
   (extract(epoch from now()) * 1000)::bigint, (extract(epoch from now()) * 1000)::bigint),
  ('product','产品', 'free', NULL, NULL, ARRAY['tag'], 100,
   (extract(epoch from now()) * 1000)::bigint, (extract(epoch from now()) * 1000)::bigint)
ON CONFLICT (key) DO NOTHING;
