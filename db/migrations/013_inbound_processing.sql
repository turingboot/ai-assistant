-- Rows written before durable Dispatcher acknowledgements were introduced have
-- already passed through the old synchronous enqueue path. Mark only that
-- historical backlog complete so deployment does not replay every conversation.
UPDATE messages
SET delivery_status = 'processed'
WHERE direction = 'in' AND delivery_status = 'received';

CREATE INDEX IF NOT EXISTS idx_messages_pending_inbound
  ON messages(id)
  WHERE direction = 'in' AND delivery_status = 'received';
