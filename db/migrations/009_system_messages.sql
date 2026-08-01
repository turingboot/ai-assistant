-- 面向客户的兜底文案,按语言存。
--
-- 背景:`localizedText({zh,en,es})` 这个形态在 skill-first 改造里被删过
-- (a146fa7「remove fixed fallback scripts and language shortcuts」),第二天又以
-- `safeSpecificationClarification` 的名字加了回来。docs/SKILLS-TOOLS-ROUTING.md
-- 把它列为反模式,理由是「第 4 种语言直接挂;改话术要改代码发版」——这两条到
-- 今天仍然成立。
--
-- 但它不能简单删掉:它是价格护栏链的终点。模型两次合规改写都失败时,必须还有
-- 一句不含金额的话可说,而那时已经不能指望模型生成。所以把文案搬进这张表,
-- 商家可以加第 4、第 5 种语言,也可以改措辞,都不用发版。
CREATE TABLE IF NOT EXISTS system_messages (
  key        text NOT NULL,
  -- 语言标签。'*' 表示兜底:目标语言没配时用它
  lang       text NOT NULL,
  text       text NOT NULL,
  updated_at bigint NOT NULL,
  PRIMARY KEY (key, lang)
);

-- 现有三语原文照搬,迁移后行为不变
INSERT INTO system_messages (key, lang, text, updated_at)
VALUES
  ('price_blocked_fallback', 'zh',
   '这个产品有多个规格，请告诉我您要查询的具体规格，我再为您确认准确价格。',
   (extract(epoch from now()) * 1000)::bigint),
  ('price_blocked_fallback', 'es',
   'Este producto tiene varias especificaciones. ¿Cuál desea consultar para que pueda confirmar el precio exacto?',
   (extract(epoch from now()) * 1000)::bigint),
  ('price_blocked_fallback', 'en',
   'This product has multiple specifications. Which exact specification would you like me to check for an accurate price?',
   (extract(epoch from now()) * 1000)::bigint),
  ('price_blocked_fallback', '*',
   'This product has multiple specifications. Which exact specification would you like me to check for an accurate price?',
   (extract(epoch from now()) * 1000)::bigint)
ON CONFLICT (key, lang) DO NOTHING;
