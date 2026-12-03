-- Agent role binding, batch 7 (docs/design/agent-role-binding.md): the Primary Admin binding and its version belong to the Agent
-- role (column agent_role = 'AGENT'), not to the id of an Agent account. A replacement of the Agent account then needs no data
-- rewrite. The Primary Admin MID (user_id) and the direct chat (chat_id) stay as stored.
-- The file can run again: the data part runs only while account_administrators has the column account_id, so the second run
-- changes nothing.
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

-- Part 2: the binding and its version. The version trigger goes first, so the changes below do not bump a version.
-- Binding: the row of the current Agent account wins, else the row with the newest created_at; the other rows are deleted
-- (dropped_count). Version: the version row of the account that won the binding stays (else the current Agent row, else the newest
-- updated_at), so the version of the winner does not change. The other version rows are deleted. Both tables then use the key
-- agent_role. One audit row with the count of deleted binding rows.
DO $$
DECLARE
  v_winner text;
  dropped bigint := 0;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
      AND table_name = 'account_administrators' AND column_name = 'account_id') THEN
    DROP TRIGGER IF EXISTS account_administrator_version_trigger ON account_administrators;

    SELECT b.account_id INTO v_winner
    FROM account_administrators b LEFT JOIN line_accounts a ON a.account_id = b.account_id
    ORDER BY COALESCE(a.product_role = 'AGENT', false) DESC, b.created_at DESC, b.account_id
    LIMIT 1;
    DELETE FROM account_administrators WHERE account_id <> v_winner;
    GET DIAGNOSTICS dropped = ROW_COUNT;

    IF v_winner IS NULL OR NOT EXISTS (SELECT 1 FROM account_administrator_versions WHERE account_id = v_winner) THEN
      SELECT v.account_id INTO v_winner
      FROM account_administrator_versions v LEFT JOIN line_accounts a ON a.account_id = v.account_id
      ORDER BY COALESCE(a.product_role = 'AGENT', false) DESC, v.updated_at DESC, v.account_id
      LIMIT 1;
    END IF;
    DELETE FROM account_administrator_versions WHERE v_winner IS NULL OR account_id <> v_winner;

    ALTER TABLE account_administrators
      ADD COLUMN agent_role text NOT NULL DEFAULT 'AGENT' CHECK (agent_role = 'AGENT');
    ALTER TABLE account_administrators DROP COLUMN account_id;
    ALTER TABLE account_administrators ADD PRIMARY KEY (agent_role, chat_type, chat_id, user_id);
    ALTER TABLE account_administrators ADD UNIQUE (agent_role, role);

    ALTER TABLE account_administrator_versions
      ADD COLUMN agent_role text NOT NULL DEFAULT 'AGENT' CHECK (agent_role = 'AGENT');
    ALTER TABLE account_administrator_versions DROP COLUMN account_id;
    ALTER TABLE account_administrator_versions ADD PRIMARY KEY (agent_role);

    IF dropped > 0 THEN
      INSERT INTO audit_logs (action, actor, details)
      VALUES ('agent_layer_migration', 'system', jsonb_build_object('phase', 'observed',
        'correlation_id', 'migration-144:primary_admin_binding', 'merged_count', 0, 'dropped_count', dropped));
    END IF;
  END IF;
END;
$$;

-- Part 3: the version trigger bumps the version of the Agent role.
CREATE OR REPLACE FUNCTION bump_account_administrator_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE account_administrator_versions SET version = version + 1, updated_at = clock_timestamp()
      WHERE agent_role = 'AGENT';
    RETURN OLD;
  END IF;
  INSERT INTO account_administrator_versions (agent_role, version)
  VALUES ('AGENT', 1)
  ON CONFLICT (agent_role) DO UPDATE
    SET version = account_administrator_versions.version + 1, updated_at = clock_timestamp();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS account_administrator_version_trigger ON account_administrators;
CREATE TRIGGER account_administrator_version_trigger
AFTER INSERT OR UPDATE OR DELETE ON account_administrators
FOR EACH ROW EXECUTE FUNCTION bump_account_administrator_version();
