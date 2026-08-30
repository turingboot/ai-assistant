CREATE TABLE IF NOT EXISTS knowledge_pipeline_state (
  name text PRIMARY KEY,
  applied_version integer NOT NULL CHECK (applied_version >= 0),
  target_version integer,
  status text NOT NULL CHECK (status IN ('current', 'running', 'failed')),
  lease_until bigint,
  last_error text,
  started_at bigint,
  completed_at bigint,
  updated_at bigint NOT NULL
);

-- Version 1 is the representation exported in db/seed-data.sql and was also
-- rebuilt by every application start before this migration. Future parser or
-- chunking changes increment the code-side version instead of adding another
-- blocking startup rebuild.
INSERT INTO knowledge_pipeline_state
  (name, applied_version, target_version, status, lease_until, last_error, started_at, completed_at, updated_at)
VALUES
  ('knowledge', 1, 1, 'current', NULL, NULL, NULL, NULL, 0)
ON CONFLICT (name) DO NOTHING;
