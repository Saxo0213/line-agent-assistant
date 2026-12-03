-- Agent role binding, batch 3 (docs/design/agent-role-binding.md): the provider sessions, the session routes and the pending turns
-- of a LINE chat belong to the Agent role. A replacement of the Agent account then keeps the session of each chat without a data
-- rewrite and without a lineage copy. The file can run again: the second run changes nothing.
--
-- Part 1: account reference of a live account id (same body as 138; same rule as toAccountRef in account-ref.ts).
CREATE OR REPLACE FUNCTION linejs_account_ref(p_account_id text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM agent_account_lineage l WHERE l.account_id = p_account_id)
      OR EXISTS (SELECT 1 FROM line_accounts a WHERE a.account_id = p_account_id AND a.product_role = 'AGENT') THEN 'role:AGENT'
    WHEN EXISTS (SELECT 1 FROM line_accounts a WHERE a.account_id = p_account_id AND a.product_role = 'PRIMARY_ADMIN') THEN 'role:PRIMARY_ADMIN'
    ELSE p_account_id
  END
$$;

-- Part 2: sessions. The new key of a LINE session is (chat_type, chat_id, provider, source_type). The account-less UI row of the
-- Agent room keeps its own key (provider only). A LINE row of an account that has no Agent role (no current or former Agent) cannot
-- carry over: it is deleted (dropped_count). Per new key the row of the current Agent account wins, else a row with a provider
-- session id, else the newest row. The other rows are deleted (merged_count).
DO $$
DECLARE
  dropped bigint;
  merged bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'agent_sessions' AND column_name = 'account_id') THEN
    DELETE FROM agent_sessions s
    WHERE s.source_type = 'line' AND linejs_account_ref(s.account_id) <> 'role:AGENT';
    GET DIAGNOSTICS dropped = ROW_COUNT;

    WITH ranked AS (
      SELECT s.ctid AS row_id, row_number() OVER (
        PARTITION BY s.chat_type, s.chat_id, s.provider, s.source_type
        ORDER BY COALESCE(a.product_role = 'AGENT', false) DESC, (s.external_session_id IS NOT NULL) DESC,
          s.updated_at DESC, s.generation DESC, s.account_id) AS rn
      FROM agent_sessions s LEFT JOIN line_accounts a ON a.account_id = s.account_id
      WHERE s.source_type = 'line'
    )
    DELETE FROM agent_sessions s USING ranked WHERE s.ctid = ranked.row_id AND ranked.rn > 1;
    GET DIAGNOSTICS merged = ROW_COUNT;

    IF merged + dropped > 0 THEN
      INSERT INTO audit_logs (action, actor, details)
      VALUES ('agent_layer_migration', 'system', jsonb_build_object('phase', 'observed',
        'correlation_id', 'migration-140:sessions', 'merged_count', merged, 'dropped_count', dropped));
    END IF;
  END IF;
END;
$$;

ALTER TABLE agent_sessions DROP COLUMN IF EXISTS account_id;
ALTER TABLE agent_sessions DROP CONSTRAINT IF EXISTS agent_sessions_ui_account_less_check;
ALTER TABLE agent_sessions ADD CONSTRAINT agent_sessions_ui_account_less_check CHECK (
  (source_type = 'ui' AND chat_type IS NULL AND chat_id IS NULL)
  OR (source_type = 'line' AND chat_type IS NOT NULL AND chat_id IS NOT NULL));
ALTER TABLE agent_sessions DROP CONSTRAINT IF EXISTS agent_sessions_line_key;
ALTER TABLE agent_sessions ADD CONSTRAINT agent_sessions_line_key UNIQUE (chat_type, chat_id, provider, source_type);

-- Part 3: routes. The old key of a LINE chat is the JSON text ["line",accountId,chatType,chatId]. The new key is
-- ["line",chatType,chatId] (the same compact JSON text as JSON.stringify gives). Only a key with an account of the Agent role takes the
-- new key. The key ["ui"] and the key of any other account stay as they are. Per new key the route of the current Agent account wins,
-- else the newest route. The other routes are deleted. merged_count counts the deleted and the changed routes.
DO $$
DECLARE
  changed bigint;
BEGIN
  CREATE TEMP TABLE migration_140_route ON COMMIT DROP AS
  SELECT r.route_key AS old_key,
    '["line",' || to_json(k.value ->> 2)::text || ',' || to_json(k.value ->> 3)::text || ']' AS new_key,
    COALESCE(a.product_role = 'AGENT', false) AS current_agent, r.updated_at
  FROM agent_session_routes r
  CROSS JOIN LATERAL (SELECT CASE WHEN r.route_key LIKE '["line",%' THEN r.route_key::jsonb END AS value) k
  LEFT JOIN line_accounts a ON a.account_id = k.value ->> 1
  WHERE jsonb_typeof(k.value) = 'array' AND jsonb_array_length(k.value) = 4 AND k.value ->> 0 = 'line'
    AND linejs_account_ref(k.value ->> 1) = 'role:AGENT';

  WITH ranked AS (
    SELECT old_key, new_key,
      row_number() OVER (PARTITION BY new_key ORDER BY current_agent DESC, updated_at DESC, old_key) AS rn
    FROM migration_140_route
  ), removed AS (
    DELETE FROM agent_session_routes r USING ranked WHERE r.route_key = ranked.old_key AND ranked.rn > 1 RETURNING 1
  ), moved AS (
    UPDATE agent_session_routes r SET route_key = ranked.new_key
    FROM ranked WHERE r.route_key = ranked.old_key AND ranked.rn = 1 RETURNING 1
  )
  SELECT (SELECT count(*) FROM removed) + (SELECT count(*) FROM moved) INTO changed;

  DROP TABLE migration_140_route;
  IF changed > 0 THEN
    INSERT INTO audit_logs (action, actor, details)
    VALUES ('agent_layer_migration', 'system', jsonb_build_object('phase', 'observed',
      'correlation_id', 'migration-140:session_routes', 'merged_count', changed));
  END IF;
END;
$$;

-- Part 4: pending turns. Same key rewrite as the routes. No pending row is deleted. merged_count counts the changed rows.
DO $$
DECLARE
  changed bigint;
BEGIN
  UPDATE agent_pending_turns p
  SET lineage_key = '["line",' || to_json(k.value ->> 2)::text || ',' || to_json(k.value ->> 3)::text || ']'
  FROM (SELECT t.pending_id, CASE WHEN t.lineage_key LIKE '["line",%' THEN t.lineage_key::jsonb END AS value
        FROM agent_pending_turns t) k
  WHERE p.pending_id = k.pending_id
    AND jsonb_typeof(k.value) = 'array' AND jsonb_array_length(k.value) = 4 AND k.value ->> 0 = 'line'
    AND linejs_account_ref(k.value ->> 1) = 'role:AGENT';
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed > 0 THEN
    INSERT INTO audit_logs (action, actor, details)
    VALUES ('agent_layer_migration', 'system', jsonb_build_object('phase', 'observed',
      'correlation_id', 'migration-140:pending_turns', 'merged_count', changed));
  END IF;
END;
$$;
