-- 商品的结构化属性。
--
-- 在此之前商品规格只有 `spec` 一个自由文本列("10mg*10vials" / "L / 黑"),
-- 消歧靠从这个串里正则提取。对医药够用(剂量写法固定),对服装不够:
-- 尺码和颜色是两个独立维度,挤在一个展示串里既难编辑也难筛选。
--
-- `spec` 保留不动 —— 它是**展示**用的:工具输出要求把规格原样返回给客户,
-- 换成结构化拼接会改变既有话术。attrs 是**结构化**的那一份,键取自
-- attribute_defs 中 roles 含 'spec' 的维度。
ALTER TABLE products ADD COLUMN IF NOT EXISTS attrs jsonb NOT NULL DEFAULT '{}'::jsonb;

-- jsonb_path_ops 比默认 GIN 小且快,代价是只支持 @> 一类的包含查询 ——
-- 而按属性筛商品正是这种查询("attrs @> {\"size\":\"L\"}")。
CREATE INDEX IF NOT EXISTS idx_products_attrs ON products USING gin (attrs jsonb_path_ops);
