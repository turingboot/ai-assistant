-- Durable customer intent/selection state is replayed instead of historical
-- business tool output. Prices, catalog descriptions, and report values stay
-- live-query-only, so publishing new data cannot leave stale facts in context.
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS agent_state jsonb NOT NULL DEFAULT '{"schemaVersion":1}'::jsonb;
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS agent_state_updated_at bigint;
