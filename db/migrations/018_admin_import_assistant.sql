CREATE TABLE admin_import_sessions (
  id text PRIMARY KEY,
  messages jsonb NOT NULL DEFAULT '[]',
  processing_token text,
  processing_until bigint NOT NULL DEFAULT 0,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);

CREATE TABLE admin_import_drafts (
  id text PRIMARY KEY,
  sequence bigserial UNIQUE,
  session_id text NOT NULL REFERENCES admin_import_sessions(id),
  status text NOT NULL CHECK (status IN ('pending', 'applied', 'superseded')),
  changes jsonb NOT NULL,
  result jsonb,
  created_at bigint NOT NULL,
  applied_at bigint
);
CREATE INDEX admin_import_drafts_session ON admin_import_drafts(session_id, sequence DESC);
