-- Agent role binding, batch 6 (docs/design/agent-role-binding.md): the chat folders (and with them the chat notes) and the
-- attachment storage folders and settings belong to the account reference of the chat owner. For the Agent that is "role:AGENT",
-- so a replacement of the Agent account needs no data rewrite. The folders on disk do not move. Only database rows change.
-- The file can run again: each part checks its marker column, so the second run changes nothing.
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

-- Part 2: chat folders. chat_folders gets account_ref in place of account_id and loses the FK to conversations. Per new key
-- (account_ref, chat_type, chat_id) one folder stays: the folder of the current Agent account, else the folder with the newest note
-- (then the newest created_at). The agent_folder_links of a loser folder move to the winner (one link per subject; a subject that
-- already has a link to the winner keeps it). The note versions of a loser folder are copied to the winner first (see below);
-- one audit row counts the copied versions (merged_count). The directory of a loser folder
-- stays on disk; its path (relative to the workspace) goes to the server log with RAISE NOTICE. One audit row with the count of
-- deleted loser folders (merged_count).
DO $$
DECLARE
  merged bigint;
  copied bigint;
  loser record;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
      AND table_name = 'chat_folders' AND column_name = 'account_id') THEN
    ALTER TABLE chat_folders ADD COLUMN account_ref text;
    UPDATE chat_folders SET account_ref = linejs_account_ref(account_id);

    CREATE TEMP TABLE migration_143_folders ON COMMIT DROP AS
      SELECT f.folder_id, f.chat_type,
        first_value(f.folder_id) OVER w AS winner_id,
        row_number() OVER w AS rn
      FROM chat_folders f
      LEFT JOIN line_accounts a ON a.account_id = f.account_id
      LEFT JOIN LATERAL (SELECT max(n.created_at) AS newest FROM chat_notes_versions n WHERE n.folder_id = f.folder_id) nn ON true
      WINDOW w AS (PARTITION BY f.account_ref, f.chat_type, f.chat_id
        ORDER BY COALESCE(a.product_role = 'AGENT', false) DESC, nn.newest DESC NULLS LAST, f.created_at DESC, f.folder_id);

    WITH candidates AS (
      SELECT l.subject_mid, l.folder_id AS loser_id, m.winner_id,
        row_number() OVER (PARTITION BY l.subject_mid, m.winner_id ORDER BY l.updated_at DESC, l.version DESC, m.rn) AS rk
      FROM agent_folder_links l JOIN migration_143_folders m ON m.folder_id = l.folder_id
      WHERE m.rn > 1
    )
    UPDATE agent_folder_links l SET folder_id = c.winner_id
    FROM candidates c
    WHERE c.rk = 1 AND l.subject_mid = c.subject_mid AND l.folder_id = c.loser_id
      AND NOT EXISTS (SELECT 1 FROM agent_folder_links x WHERE x.subject_mid = c.subject_mid AND x.folder_id = c.winner_id);

    -- No note version is lost. Before the loser folders go, every version of a loser is copied to its winner as a new version
    -- (text, author, job_id and created_at stay) after the highest version of the winner, in the order of the loser created_at, then
    -- the loser version. A winner that had a note before gets one more version, a copy of its own newest version with created_at now,
    -- so its current note stays its own note. A winner without a note gets no extra version: the newest copied note is its note.
    -- No version is pruned here; the repository prunes to the newest 50 at the next write.
    CREATE TEMP TABLE migration_143_winners ON COMMIT DROP AS
      SELECT w.winner_id, base.version AS base_version, base.text AS base_text, base.author AS base_author, base.job_id AS base_job_id
      FROM (SELECT DISTINCT winner_id FROM migration_143_folders WHERE rn > 1) w
      LEFT JOIN LATERAL (SELECT n.version, n.text, n.author, n.job_id FROM chat_notes_versions n
        WHERE n.folder_id = w.winner_id ORDER BY n.version DESC LIMIT 1) base ON true;

    INSERT INTO chat_notes_versions (folder_id, version, text, author, job_id, created_at)
      SELECT w.winner_id, COALESCE(w.base_version, 0) + row_number() OVER (
          PARTITION BY w.winner_id ORDER BY n.created_at, n.version, n.folder_id),
        n.text, n.author, n.job_id, n.created_at
      FROM migration_143_folders m
      JOIN migration_143_winners w ON w.winner_id = m.winner_id
      JOIN chat_notes_versions n ON n.folder_id = m.folder_id
      WHERE m.rn > 1;
    GET DIAGNOSTICS copied = ROW_COUNT;

    INSERT INTO chat_notes_versions (folder_id, version, text, author, job_id, created_at)
      SELECT w.winner_id, (SELECT max(n.version) FROM chat_notes_versions n WHERE n.folder_id = w.winner_id) + 1,
        w.base_text, w.base_author, w.base_job_id, clock_timestamp()
      FROM migration_143_winners w
      WHERE w.base_version IS NOT NULL
        AND (SELECT max(n.version) FROM chat_notes_versions n WHERE n.folder_id = w.winner_id) > w.base_version;
    DROP TABLE migration_143_winners;

    FOR loser IN SELECT m.folder_id, m.chat_type, m.winner_id FROM migration_143_folders m WHERE m.rn > 1 ORDER BY m.chat_type, m.folder_id LOOP
      RAISE NOTICE 'migration 143: chat folder not kept: %, kept folder: %',
        CASE WHEN loser.chat_type = 'direct' THEN 'chats' ELSE 'groups' END || chr(92) || loser.folder_id,
        CASE WHEN loser.chat_type = 'direct' THEN 'chats' ELSE 'groups' END || chr(92) || loser.winner_id;
    END LOOP;

    DELETE FROM chat_folders f USING migration_143_folders m WHERE f.folder_id = m.folder_id AND m.rn > 1;
    GET DIAGNOSTICS merged = ROW_COUNT;
    DROP TABLE migration_143_folders;

    -- The column drop also drops UNIQUE (account_id, chat_type, chat_id) and the FK to conversations.
    ALTER TABLE chat_folders DROP COLUMN account_id;
    ALTER TABLE chat_folders ALTER COLUMN account_ref SET NOT NULL;
    ALTER TABLE chat_folders ADD CONSTRAINT chat_folders_account_ref_chat_type_chat_id_key UNIQUE (account_ref, chat_type, chat_id);

    IF merged > 0 THEN
      INSERT INTO audit_logs (action, actor, details)
      VALUES ('agent_layer_migration', 'system', jsonb_build_object('phase', 'observed',
        'correlation_id', 'migration-143:chat_folders', 'merged_count', merged));
    END IF;
    IF copied > 0 THEN
      INSERT INTO audit_logs (action, actor, details)
      VALUES ('agent_layer_migration', 'system', jsonb_build_object('phase', 'observed',
        'correlation_id', 'migration-143:chat_notes', 'merged_count', copied));
    END IF;
  END IF;
END;
$$;

-- Part 3: attachment storage settings. Per new key (account_ref, chat_type, chat_id) the row of the current Agent account wins, else
-- the newest updated_at. One audit row with the count of deleted rows (merged_count).
DO $$
DECLARE
  merged bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
      AND table_name = 'attachment_storage_settings' AND column_name = 'account_id') THEN
    ALTER TABLE attachment_storage_settings ADD COLUMN account_ref text;
    UPDATE attachment_storage_settings SET account_ref = linejs_account_ref(account_id);

    WITH ranked AS (
      SELECT s.ctid AS row_id, row_number() OVER (
        PARTITION BY s.account_ref, s.chat_type, s.chat_id
        ORDER BY COALESCE(a.product_role = 'AGENT', false) DESC, s.updated_at DESC, s.account_id) AS rn
      FROM attachment_storage_settings s LEFT JOIN line_accounts a ON a.account_id = s.account_id
    )
    DELETE FROM attachment_storage_settings s USING ranked WHERE s.ctid = ranked.row_id AND ranked.rn > 1;
    GET DIAGNOSTICS merged = ROW_COUNT;

    ALTER TABLE attachment_storage_settings DROP COLUMN account_id;
    ALTER TABLE attachment_storage_settings ALTER COLUMN account_ref SET NOT NULL;
    ALTER TABLE attachment_storage_settings ADD PRIMARY KEY (account_ref, chat_type, chat_id);

    IF merged > 0 THEN
      INSERT INTO audit_logs (action, actor, details)
      VALUES ('agent_layer_migration', 'system', jsonb_build_object('phase', 'observed',
        'correlation_id', 'migration-143:storage_settings', 'merged_count', merged));
    END IF;
  END IF;
END;
$$;

-- Part 4: attachment storage folders. Per new key the default folder of the current Agent account wins, else the newest updated_at.
-- The classification folders of all accounts stay, with three limits that the repository rules also give: a classification folder
-- with the same path (case-insensitive, without a trailing separator) as an earlier folder of the chat, or as the kept default folder,
-- is deleted, and a chat keeps at most 10 classification folders (the Agent account first, then the oldest). The copy jobs that wait
-- for a deleted folder become superseded (same as removeFolder in attachment-storage-repository.ts). One audit row with the count of
-- deleted folders (merged_count).
DO $$
DECLARE
  merged bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
      AND table_name = 'attachment_storage_folders' AND column_name = 'account_id') THEN
    ALTER TABLE attachment_storage_folders ADD COLUMN account_ref text;
    UPDATE attachment_storage_folders SET account_ref = linejs_account_ref(account_id);

    CREATE TEMP TABLE migration_143_drop ON COMMIT DROP AS
      WITH base AS (
        SELECT f.folder_id, f.account_ref, f.chat_type, f.chat_id, f.kind, f.created_at, f.updated_at,
          COALESCE(a.product_role = 'AGENT', false) AS is_agent,
          lower(regexp_replace(f.root, '[\\/]+$', '')) AS path_key
        FROM attachment_storage_folders f LEFT JOIN line_accounts a ON a.account_id = f.account_id
      ), defaults AS (
        SELECT b.folder_id, b.account_ref, b.chat_type, b.chat_id, b.path_key, row_number() OVER (
          PARTITION BY b.account_ref, b.chat_type, b.chat_id
          ORDER BY b.is_agent DESC, b.updated_at DESC, b.created_at DESC, b.folder_id) AS rn
        FROM base b WHERE b.kind = 'default'
      ), classified AS (
        SELECT b.folder_id, b.account_ref, b.chat_type, b.chat_id, b.is_agent, b.created_at, row_number() OVER (
          PARTITION BY b.account_ref, b.chat_type, b.chat_id, b.path_key
          ORDER BY b.is_agent DESC, b.created_at, b.folder_id) AS dup_rn
        FROM base b
        WHERE b.kind = 'classified' AND NOT EXISTS (
          SELECT 1 FROM defaults d WHERE d.rn = 1 AND d.account_ref = b.account_ref AND d.chat_type = b.chat_type
            AND d.chat_id = b.chat_id AND d.path_key = b.path_key)
      ), capped AS (
        SELECT c.folder_id, row_number() OVER (
          PARTITION BY c.account_ref, c.chat_type, c.chat_id ORDER BY c.is_agent DESC, c.created_at, c.folder_id) AS cap_rn
        FROM classified c WHERE c.dup_rn = 1
      )
      SELECT d.folder_id FROM defaults d WHERE d.rn > 1
      UNION
      SELECT b.folder_id FROM base b
      WHERE b.kind = 'classified'
        AND NOT EXISTS (SELECT 1 FROM capped p WHERE p.folder_id = b.folder_id AND p.cap_rn <= 10);

    UPDATE attachment_storage_jobs j
    SET status = 'superseded', claim_token = NULL, claimed_at = NULL, updated_at = clock_timestamp()
    WHERE j.target_kind = 'secondary' AND j.status IN ('queued', 'claimed', 'failed')
      AND j.folder_id IN (SELECT folder_id FROM migration_143_drop);

    DELETE FROM attachment_storage_folders f USING migration_143_drop d WHERE f.folder_id = d.folder_id;
    GET DIAGNOSTICS merged = ROW_COUNT;
    DROP TABLE migration_143_drop;

    -- The column drop also drops the two indexes that name account_id. They return with account_ref.
    DROP INDEX IF EXISTS attachment_storage_folders_chat_idx;
    DROP INDEX IF EXISTS attachment_storage_folders_default_idx;
    ALTER TABLE attachment_storage_folders DROP COLUMN account_id;
    ALTER TABLE attachment_storage_folders ALTER COLUMN account_ref SET NOT NULL;
    CREATE INDEX attachment_storage_folders_chat_idx ON attachment_storage_folders (account_ref, chat_type, chat_id, created_at, folder_id);
    CREATE UNIQUE INDEX attachment_storage_folders_default_idx ON attachment_storage_folders (account_ref, chat_type, chat_id) WHERE kind = 'default';

    IF merged > 0 THEN
      INSERT INTO audit_logs (action, actor, details)
      VALUES ('agent_layer_migration', 'system', jsonb_build_object('phase', 'observed',
        'correlation_id', 'migration-143:storage_folders', 'merged_count', merged));
    END IF;
  END IF;
END;
$$;
