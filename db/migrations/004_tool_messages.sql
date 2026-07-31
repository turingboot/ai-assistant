-- Tool calls become part of the durable transcript so a rebuilt session can
-- replay them. Prose replay alone left the model with only its own wording,
-- which is how confirmed SKUs, specifications and COA facts got lost.
--
-- They live in `messages` rather than a side table so the existing monotonic
-- `id` keeps the exact interleaving of a turn (user → tool calls → reply);
-- ordering two tables by timestamp would only approximate it. It also means
-- clearConversationHistory keeps clearing everything for a customer.
ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_direction_check;
ALTER TABLE messages ADD CONSTRAINT messages_direction_check
  CHECK (direction IN ('in','out','tool'));

-- Set only for direction = 'tool'. tool_call_id and tool_name are what the
-- provider needs to pair a result back to its call on replay.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS tool_call_id text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS tool_name text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS tool_arguments jsonb;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS tool_is_error boolean;
