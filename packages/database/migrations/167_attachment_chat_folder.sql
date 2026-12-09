-- The download folder of each chat is fixed: the folder "附件" inside the chat folder. Classification folders are subfolders of it.
-- A folder row now has a placement. `legacy`: an absolute path in `root` (the old design). `chat_attachments`: `root` is empty and
-- `relative_root` names the folder inside "附件" ('' is "附件" itself, 'a/b' is a subfolder). Same migration: no row and no file is deleted.
ALTER TABLE attachment_storage_folders
  ADD COLUMN retired_at timestamptz,
  ADD COLUMN retired_reason text,
  ADD COLUMN placement text NOT NULL DEFAULT 'legacy',
  ADD COLUMN relative_root text,
  -- Set on the active default folder when the history of the chat is copied to "附件" (one page of the back-fill is done for the chat).
  ADD COLUMN backfilled_at timestamptz;

-- Every existing folder row points to an old location. Retire it (the row, the path and the copies on disk stay).
UPDATE attachment_storage_folders
SET retired_at = clock_timestamp(), retired_reason = 'legacy_location', placement = 'legacy', updated_at = clock_timestamp()
WHERE retired_at IS NULL;

-- Waiting copies of a retired folder will not run. Completed jobs stay unchanged. ('superseded' is allowed by migration 086.)
UPDATE attachment_storage_jobs j
SET status = 'superseded', claim_token = NULL, claimed_at = NULL, updated_at = clock_timestamp()
WHERE j.target_kind = 'secondary' AND j.status IN ('queued', 'claimed', 'failed')
  AND (j.folder_id IS NULL OR j.folder_id IN (SELECT f.folder_id FROM attachment_storage_folders f WHERE f.retired_at IS NOT NULL));

ALTER TABLE attachment_storage_folders
  ADD CONSTRAINT attachment_storage_folders_retired_reason_check CHECK (retired_reason IS NULL OR retired_reason IN ('legacy_location')),
  ADD CONSTRAINT attachment_storage_folders_retired_pair_check CHECK ((retired_at IS NULL) = (retired_reason IS NULL)),
  ADD CONSTRAINT attachment_storage_folders_placement_check CHECK (placement IN ('legacy', 'chat_attachments')),
  ADD CONSTRAINT attachment_storage_folders_relative_root_check CHECK (relative_root IS NULL
    OR (length(relative_root) <= 512 AND relative_root !~ '(^/|/$|//|\\)')),
  -- A legacy row has no relative root. A chat_attachments row has one: empty for the default folder, not empty for a classification folder.
  ADD CONSTRAINT attachment_storage_folders_placement_root_check CHECK ((placement = 'legacy') = (relative_root IS NULL)),
  ADD CONSTRAINT attachment_storage_folders_placement_kind_check CHECK (placement = 'legacy' OR ((kind = 'default') = (relative_root = '')));

-- A chat_attachments row has no absolute path.
ALTER TABLE attachment_storage_folders DROP CONSTRAINT IF EXISTS attachment_storage_folders_root_check;
ALTER TABLE attachment_storage_folders ADD CONSTRAINT attachment_storage_folders_root_check CHECK (
  (placement = 'chat_attachments' AND root = '') OR (placement = 'legacy' AND root <> '' AND length(root) <= 1024));

-- One active default folder for each chat. Retired rows do not count.
DROP INDEX IF EXISTS attachment_storage_folders_default_idx;
CREATE UNIQUE INDEX attachment_storage_folders_default_idx ON attachment_storage_folders (account_ref, chat_type, chat_id)
  WHERE kind = 'default' AND retired_at IS NULL;
-- One active folder for each relative path in a chat (case-insensitive, like the file system).
CREATE UNIQUE INDEX attachment_storage_folders_relative_root_idx ON attachment_storage_folders (account_ref, chat_type, chat_id, lower(relative_root))
  WHERE retired_at IS NULL AND relative_root IS NOT NULL;
CREATE INDEX attachment_storage_folders_active_idx ON attachment_storage_folders (account_ref, chat_type, chat_id, created_at, folder_id)
  WHERE retired_at IS NULL;
