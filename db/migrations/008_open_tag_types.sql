-- 打开知识分块的标签词表。
--
-- 原 CHECK 只认 sku/model/report/batch/product/cas —— 后三个是医药词汇,
-- 卖服装的想按「季节」「材质」打标就无处落。取值改由 attribute_defs 中
-- roles 含 'tag' 的维度约束(应用层校验),不下沉为外键:删掉一个维度不该让
-- 历史分块上的标签级联消失。
ALTER TABLE knowledge_chunk_tags DROP CONSTRAINT IF EXISTS knowledge_chunk_tags_tag_type_check;

-- 给内置的标签维度补上抽取正则。此前它们是 'free'(只登记名字、不参与抽取),
-- 因为抽取逻辑写死在 extractDocumentTags 里。现在配了 pattern 的维度可以
-- 追加标签,内置抽取器继续保留 —— 对非医药品类它们只是不命中而已。
UPDATE attribute_defs SET value_kind = 'pattern',
  pattern = 'CAS\s*(?:No\.?)?\s*[:：#]?\s*([0-9-]{5,})',
  updated_at = (extract(epoch from now()) * 1000)::bigint
 WHERE key = 'cas';

UPDATE attribute_defs SET value_kind = 'pattern',
  pattern = '(?:Batch|Lot)\s*(?:No\.?|Number)\s*[:：#]?\s*([A-Za-z0-9][A-Za-z0-9_-]{1,63})',
  updated_at = (extract(epoch from now()) * 1000)::bigint
 WHERE key = 'batch';
