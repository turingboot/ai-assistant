ALTER TABLE conversations ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'meta';
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS account_id text NOT NULL DEFAULT 'legacy-meta';
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS external_user_id text;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS display_phone text;

UPDATE conversations SET external_user_id = wa_id WHERE external_user_id IS NULL;
ALTER TABLE conversations ALTER COLUMN external_user_id SET NOT NULL;

ALTER TABLE messages ADD COLUMN IF NOT EXISTS external_message_id text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS provider_message_id text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS delivery_status text NOT NULL DEFAULT 'stored';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS delivery_error text;
UPDATE messages SET external_message_id = wamid WHERE external_message_id IS NULL AND wamid IS NOT NULL;
UPDATE messages SET delivery_status = 'received' WHERE direction = 'in';
UPDATE messages SET delivery_status = 'sent' WHERE direction = 'out';

CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_channel_identity
  ON conversations(channel, account_id, external_user_id);

CREATE TABLE IF NOT EXISTS channel_instances (
  channel text NOT NULL,
  account_id text NOT NULL,
  state text NOT NULL,
  last_event_at bigint NOT NULL,
  last_error text,
  PRIMARY KEY(channel, account_id)
);
