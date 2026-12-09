-- Primary Admin first import: cancel and purge (docs/architecture/primary-admin-history-import.md).
-- Part 1: a source in state PURGING is being deleted. It has no read capability and the account does not select it.
ALTER TABLE line_account_sources DROP CONSTRAINT IF EXISTS line_account_sources_state_check;
ALTER TABLE line_account_sources ADD CONSTRAINT line_account_sources_state_check
  CHECK (state IN ('ACTIVE', 'FENCED', 'RETIRED', 'PURGING'));

-- Part 2: rows that an external import creates carry the source that created them.
-- Only an INSERT of an external import writes the column. An UPDATE never changes it.
-- No foreign key: the source row is deleted at the end of a purge, and a kept row must not block that delete.
ALTER TABLE conversations ADD COLUMN created_by_source_id uuid;
ALTER TABLE conversation_members ADD COLUMN created_by_source_id uuid;
ALTER TABLE line_contacts ADD COLUMN created_by_source_id uuid;

CREATE INDEX conversations_created_by_source_idx ON conversations (account_id, created_by_source_id)
  WHERE created_by_source_id IS NOT NULL;
CREATE INDEX conversation_members_created_by_source_idx ON conversation_members (account_id, created_by_source_id)
  WHERE created_by_source_id IS NOT NULL;
CREATE INDEX line_contacts_created_by_source_idx ON line_contacts (account_id, created_by_source_id)
  WHERE created_by_source_id IS NOT NULL;

-- The purge finds the messages of one import by the prefix 'external:<source_id>:' of event_id.
-- The index holds only external messages. The purge query repeats the predicate so the planner can use it.
CREATE INDEX messages_external_event_idx ON messages (account_id, event_id text_pattern_ops)
  WHERE event_id LIKE 'external:%';

-- Part 3: files that a purge must delete after the database rows are gone.
-- A row is written in the same transaction that deletes the message. The file runner deletes the file, then the row.
-- root_kind says which root holds relative_path:
--   primary_attachment          attachments.relative_path, under the primary attachment root
--   primary_thumbnail           external_attachment_sources.thumbnail_relative_path, under the primary attachment root
--   secondary_chat_attachments  attachment_storage_jobs.target_relative_path of a chat_attachments folder;
--                               root_ref is jsonb text {"accountId","chatType","chatId","relativeRoot"}: the root is the
--                               attachments folder of that chat plus relativeRoot (the same root that the copy used)
-- A copy in a legacy (retired) folder is not queued: files in retired locations stay untouched.
-- root_ref is the empty string for the two primary kinds.
-- No foreign key: the source row is deleted only when no row of this table is left for the source.
CREATE TABLE external_import_purge_files (
  source_id uuid NOT NULL,
  root_kind text NOT NULL CHECK (root_kind IN ('primary_attachment', 'primary_thumbnail', 'secondary_chat_attachments')),
  root_ref text NOT NULL DEFAULT '' CHECK (length(root_ref) <= 2048),
  relative_path text NOT NULL CHECK (relative_path <> '' AND length(relative_path) <= 2048),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, root_kind, root_ref, relative_path),
  CHECK ((root_kind IN ('primary_attachment', 'primary_thumbnail')) = (root_ref = ''))
);
