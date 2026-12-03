-- Agent role binding, batch 5 (docs/design/agent-role-binding.md): the chats in the filter of a task trigger and the external MCP
-- sessions belong to the Agent role. A replacement of the Agent account then needs no data rewrite.
-- The file can run again: the second run changes nothing.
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

-- Part 2: task triggers. In filter.chats[] each accountId becomes an account reference. A chat that is a duplicate after the
-- rewrite is dropped (first one stays). A value that is already a reference has no row in line_accounts, so it stays as it is.
-- The helper functions are dropped at the end of this file. One audit row with the count of changed triggers (merged_count).
CREATE OR REPLACE FUNCTION linejs_ref_chats(p_filter jsonb) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN jsonb_typeof(p_filter -> 'chats') <> 'array' THEN p_filter
    ELSE jsonb_set(p_filter, '{chats}', COALESCE((
      SELECT jsonb_agg(ranked.item ORDER BY ranked.ord)
      FROM (
        SELECT rewritten.item, rewritten.ord,
          row_number() OVER (PARTITION BY rewritten.item -> 'accountId', rewritten.item -> 'chatType', rewritten.item -> 'chatId'
            ORDER BY rewritten.ord) AS rn
        FROM (
          SELECT CASE
              WHEN jsonb_typeof(e.value) = 'object' AND jsonb_typeof(e.value -> 'accountId') = 'string'
                THEN jsonb_set(e.value, '{accountId}', to_jsonb(linejs_account_ref(e.value ->> 'accountId')))
              ELSE e.value
            END AS item, e.ord
          FROM jsonb_array_elements(p_filter -> 'chats') WITH ORDINALITY AS e(value, ord)
        ) rewritten
      ) ranked
      WHERE ranked.rn = 1), '[]'::jsonb))
  END
$$;

DO $$
DECLARE
  changed bigint;
BEGIN
  UPDATE agent_task_triggers t
  SET filter = linejs_ref_chats(t.filter)
  WHERE jsonb_typeof(t.filter) = 'object' AND jsonb_typeof(t.filter -> 'chats') = 'array'
    AND t.filter IS DISTINCT FROM linejs_ref_chats(t.filter);
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed > 0 THEN
    INSERT INTO audit_logs (action, actor, details)
    VALUES ('agent_layer_migration', 'system', jsonb_build_object('phase', 'observed',
      'correlation_id', 'migration-142:task_triggers', 'merged_count', changed));
  END IF;
END;
$$;

DROP FUNCTION linejs_ref_chats(jsonb);

-- Part 3: external sessions. The number `seq` becomes unique for the whole table. The seq of an open session stays. Per seq value
-- the row that stays is the open row with the newest created_at (an open row before a closed row; session_key breaks a tie). Every
-- other row of that value gets a new number above the current highest seq, so closed rows are renumbered first and an older open
-- row only when another open row has the same value. Then account_id is dropped (with UNIQUE (account_id, seq)) and UNIQUE (seq)
-- is added. One audit row with the count of renumbered sessions (merged_count).
DO $$
DECLARE
  renumbered bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
      AND table_name = 'external_sessions' AND column_name = 'account_id') THEN
    CREATE TEMP TABLE migration_142_seq ON COMMIT DROP AS
      SELECT session_key,
        row_number() OVER (PARTITION BY seq ORDER BY (closed_at IS NULL) DESC, created_at DESC, session_key) AS keep_rank
      FROM external_sessions;
    -- The renumbered rows get the new numbers in the order of created_at.
    WITH moving AS (
      SELECT s.session_key,
        row_number() OVER (ORDER BY s.created_at, s.session_key) AS n
      FROM external_sessions s JOIN migration_142_seq q ON q.session_key = s.session_key
      WHERE q.keep_rank > 1
    ), highest AS (SELECT COALESCE(MAX(seq), 0) AS max_seq FROM external_sessions)
    UPDATE external_sessions s SET seq = highest.max_seq + moving.n
    FROM moving, highest WHERE s.session_key = moving.session_key;
    GET DIAGNOSTICS renumbered = ROW_COUNT;
    DROP TABLE migration_142_seq;

    ALTER TABLE external_sessions DROP COLUMN account_id;
    ALTER TABLE external_sessions ADD CONSTRAINT external_sessions_seq_key UNIQUE (seq);

    IF renumbered > 0 THEN
      INSERT INTO audit_logs (action, actor, details)
      VALUES ('agent_layer_migration', 'system', jsonb_build_object('phase', 'observed',
        'correlation_id', 'migration-142:external_sessions', 'merged_count', renumbered));
    END IF;
  END IF;
END;
$$;

-- Part 4: external session watches. The key becomes (session_key, chat_id). Rows of one key merge into one row: the newest
-- last_sent_at, the latest expires_at, and closed_at NULL when one row is open (else the latest closed_at). One audit row with the
-- count of rows that merged away (merged_count).
DO $$
DECLARE
  merged bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
      AND table_name = 'external_session_watches' AND column_name = 'account_id') THEN
    ALTER TABLE external_session_watches DROP CONSTRAINT external_session_watches_pkey;
    DROP INDEX IF EXISTS external_session_watches_chat_idx;

    CREATE TEMP TABLE migration_142_watch ON COMMIT DROP AS
      SELECT session_key, chat_id, max(account_id) AS account_id, max(last_sent_at) AS last_sent_at, max(expires_at) AS expires_at,
        CASE WHEN bool_or(closed_at IS NULL) THEN NULL ELSE max(closed_at) END AS closed_at, count(*) AS row_count
      FROM external_session_watches GROUP BY session_key, chat_id HAVING count(*) > 1;
    SELECT COALESCE(sum(row_count - 1), 0) INTO merged FROM migration_142_watch;

    DELETE FROM external_session_watches w USING migration_142_watch m WHERE w.session_key = m.session_key AND w.chat_id = m.chat_id;
    INSERT INTO external_session_watches (session_key, account_id, chat_id, last_sent_at, expires_at, closed_at)
      SELECT session_key, account_id, chat_id, last_sent_at, expires_at, closed_at FROM migration_142_watch;
    DROP TABLE migration_142_watch;

    ALTER TABLE external_session_watches DROP COLUMN account_id;
    ALTER TABLE external_session_watches ADD CONSTRAINT external_session_watches_pkey PRIMARY KEY (session_key, chat_id);
    CREATE INDEX external_session_watches_chat_idx ON external_session_watches (chat_id, last_sent_at DESC) WHERE closed_at IS NULL;

    IF merged > 0 THEN
      INSERT INTO audit_logs (action, actor, details)
      VALUES ('agent_layer_migration', 'system', jsonb_build_object('phase', 'observed',
        'correlation_id', 'migration-142:external_session_watches', 'merged_count', merged));
    END IF;
  END IF;
END;
$$;
