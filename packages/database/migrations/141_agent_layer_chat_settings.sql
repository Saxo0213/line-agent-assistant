-- Agent role binding, batch 4 (docs/design/agent-role-binding.md): the per-chat Agent settings, the free mode and the project folders
-- of a chat belong to the Agent role. A replacement of the Agent account then keeps them without a data rewrite.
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

-- Part 2: per-chat Agent settings. The new table has the key (chat_type, chat_id). It is filled once, when the table is created, from
-- the Agent columns of conversations (agent_enabled, default_provider, claude_model, codex_model, persona_description,
-- persona_liveliness). Only a row that differs from the defaults is copied. The default of agent_enabled is true for the local Agent
-- room (chat id __local_agent_room__) and false for every other chat. A row of an account that has no Agent role (no current or
-- former Agent) is not copied (dropped_count). Per chat the row of the current Agent account wins, else the newest updated_at. The
-- other rows are not copied (merged_count). The old columns of conversations stay in place and are not read or written any more.
DO $$
DECLARE
  dropped bigint;
  merged bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'agent_chat_settings') THEN
    CREATE TABLE agent_chat_settings (
      chat_type text NOT NULL CHECK (chat_type IN ('direct', 'group', 'room', 'community', 'thread')),
      chat_id text NOT NULL CHECK (chat_id <> ''),
      agent_enabled boolean NOT NULL DEFAULT false,
      default_provider text NULL CHECK (default_provider IS NULL OR default_provider IN ('codex', 'claude')),
      claude_model text NULL CHECK (claude_model IS NULL OR claude_model IN ('haiku', 'sonnet', 'opus')),
      codex_model text NULL CHECK (codex_model IS NULL OR (char_length(codex_model) BETWEEN 1 AND 128 AND codex_model ~ '^[A-Za-z0-9._:/-]+$'
        AND lower(codex_model) NOT IN ('haiku', 'sonnet', 'opus'))),
      persona_description text NULL CHECK (persona_description IS NULL OR length(persona_description) <= 500),
      persona_liveliness text NULL CHECK (persona_liveliness IS NULL OR persona_liveliness IN ('quiet', 'normal', 'lively')),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (chat_type, chat_id)
    );

    CREATE TEMP TABLE migration_141_chat ON COMMIT DROP AS
    SELECT c.account_id, c.chat_type, c.chat_id, c.agent_enabled, c.default_provider, c.claude_model, c.codex_model,
      c.persona_description, c.persona_liveliness, c.created_at, c.updated_at,
      COALESCE(a.product_role = 'AGENT', false) AS current_agent,
      linejs_account_ref(c.account_id) = 'role:AGENT' AS agent_role
    FROM conversations c LEFT JOIN line_accounts a ON a.account_id = c.account_id
    WHERE c.agent_enabled <> (c.chat_id = '__local_agent_room__')
      OR c.default_provider IS NOT NULL OR c.claude_model IS NOT NULL OR c.codex_model IS NOT NULL
      OR c.persona_description IS NOT NULL OR c.persona_liveliness IS NOT NULL;

    SELECT count(*) INTO dropped FROM migration_141_chat WHERE NOT agent_role;

    CREATE TEMP TABLE migration_141_ranked ON COMMIT DROP AS
    SELECT t.*, row_number() OVER (PARTITION BY t.chat_type, t.chat_id
      ORDER BY t.current_agent DESC, t.updated_at DESC, t.account_id) AS rn
    FROM migration_141_chat t WHERE t.agent_role;

    SELECT count(*) INTO merged FROM migration_141_ranked WHERE rn > 1;

    INSERT INTO agent_chat_settings (chat_type, chat_id, agent_enabled, default_provider, claude_model, codex_model,
      persona_description, persona_liveliness, created_at, updated_at)
    SELECT chat_type, chat_id, agent_enabled, default_provider, claude_model, codex_model,
      persona_description, persona_liveliness, created_at, updated_at
    FROM migration_141_ranked WHERE rn = 1;

    DROP TABLE migration_141_ranked;

    DROP TABLE migration_141_chat;
    IF merged + dropped > 0 THEN
      INSERT INTO audit_logs (action, actor, details)
      VALUES ('agent_layer_migration', 'system', jsonb_build_object('phase', 'observed',
        'correlation_id', 'migration-141:chat_settings', 'merged_count', merged, 'dropped_count', dropped));
    END IF;
  END IF;
END;
$$;

-- Part 3: free mode. A row of an account that has no Agent role is deleted (dropped_count). Per chat the row of the current Agent
-- account wins, else the latest expires_at. The other rows are deleted (merged_count). The key becomes (chat_type, chat_id).
DO $$
DECLARE
  dropped bigint;
  merged bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'room_free_mode' AND column_name = 'account_id') THEN
    DELETE FROM room_free_mode r WHERE linejs_account_ref(r.account_id) <> 'role:AGENT';
    GET DIAGNOSTICS dropped = ROW_COUNT;

    WITH ranked AS (
      SELECT r.ctid AS row_id, row_number() OVER (
        PARTITION BY r.chat_type, r.chat_id
        ORDER BY COALESCE(a.product_role = 'AGENT', false) DESC, r.expires_at DESC, r.updated_at DESC, r.account_id) AS rn
      FROM room_free_mode r LEFT JOIN line_accounts a ON a.account_id = r.account_id
    )
    DELETE FROM room_free_mode r USING ranked WHERE r.ctid = ranked.row_id AND ranked.rn > 1;
    GET DIAGNOSTICS merged = ROW_COUNT;

    IF merged + dropped > 0 THEN
      INSERT INTO audit_logs (action, actor, details)
      VALUES ('agent_layer_migration', 'system', jsonb_build_object('phase', 'observed',
        'correlation_id', 'migration-141:room_free_mode', 'merged_count', merged, 'dropped_count', dropped));
    END IF;
  END IF;
END;
$$;

ALTER TABLE room_free_mode DROP COLUMN IF EXISTS account_id;
ALTER TABLE room_free_mode DROP CONSTRAINT IF EXISTS room_free_mode_pkey;
ALTER TABLE room_free_mode ADD CONSTRAINT room_free_mode_pkey PRIMARY KEY (chat_type, chat_id);

-- Part 4: project folders. Same rules as the free mode, with the key (chat_type, chat_id, path). Per key the row of the current Agent
-- account wins, else the newest updated_at.
DO $$
DECLARE
  dropped bigint;
  merged bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'agent_project_folders' AND column_name = 'account_id') THEN
    DELETE FROM agent_project_folders f WHERE linejs_account_ref(f.account_id) <> 'role:AGENT';
    GET DIAGNOSTICS dropped = ROW_COUNT;

    WITH ranked AS (
      SELECT f.ctid AS row_id, row_number() OVER (
        PARTITION BY f.chat_type, f.chat_id, f.path
        ORDER BY COALESCE(a.product_role = 'AGENT', false) DESC, f.updated_at DESC, f.created_at DESC, f.account_id) AS rn
      FROM agent_project_folders f LEFT JOIN line_accounts a ON a.account_id = f.account_id
    )
    DELETE FROM agent_project_folders f USING ranked WHERE f.ctid = ranked.row_id AND ranked.rn > 1;
    GET DIAGNOSTICS merged = ROW_COUNT;

    IF merged + dropped > 0 THEN
      INSERT INTO audit_logs (action, actor, details)
      VALUES ('agent_layer_migration', 'system', jsonb_build_object('phase', 'observed',
        'correlation_id', 'migration-141:project_folders', 'merged_count', merged, 'dropped_count', dropped));
    END IF;
  END IF;
END;
$$;

ALTER TABLE agent_project_folders DROP COLUMN IF EXISTS account_id;
ALTER TABLE agent_project_folders DROP CONSTRAINT IF EXISTS agent_project_folders_pkey;
ALTER TABLE agent_project_folders ADD CONSTRAINT agent_project_folders_pkey PRIMARY KEY (chat_type, chat_id, path);
