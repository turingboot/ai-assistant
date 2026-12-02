-- v2 stores one atomic product focus. A v1 quantity/batch cannot be proven to
-- belong to the selected product after JSON patch updates, so only a product
-- that still resolves to a canonical catalog row is retained during upgrade.
UPDATE conversations AS conversation
SET agent_state = jsonb_build_object(
      'schemaVersion', 2,
      'focus', jsonb_strip_nulls(jsonb_build_object(
        'product', jsonb_strip_nulls(jsonb_build_object(
          'code', product.code,
          'name', product.name,
          'specification', NULLIF(BTRIM(product.spec), '')
        )),
        'updatedAt', COALESCE(
          conversation.agent_state_updated_at,
          (EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::bigint
        )
      ))
    ),
    agent_state_updated_at = COALESCE(
      conversation.agent_state_updated_at,
      (EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::bigint
    )
FROM products AS product
WHERE conversation.agent_state ->> 'schemaVersion' = '1'
  AND product.code = conversation.agent_state #>> '{selectedProduct,code}';

-- Unknown, malformed, and v1 rows whose product no longer exists are safer to
-- reset than to carry forward guessed intent. This update is idempotent.
UPDATE conversations
SET agent_state = '{"schemaVersion":2}'::jsonb,
    agent_state_updated_at = NULL
WHERE agent_state ->> 'schemaVersion' IS DISTINCT FROM '2';

ALTER TABLE conversations
  ALTER COLUMN agent_state SET DEFAULT '{"schemaVersion":2}'::jsonb;
