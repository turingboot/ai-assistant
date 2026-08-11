-- Older local databases may have this table from before the task name was
-- persisted. CREATE TABLE IF NOT EXISTS in migration 010 cannot add it.
ALTER TABLE product_description_tasks
  ADD COLUMN IF NOT EXISTS current_product_name text;
