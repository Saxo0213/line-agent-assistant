-- Chat work notes (docs/design/chat-work-notes.md).
-- One note per chat folder. Every write is a new version; the note of a chat is its newest version.
CREATE TABLE chat_notes_versions (
  folder_id uuid NOT NULL REFERENCES chat_folders(folder_id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  text text NOT NULL CHECK (octet_length(text) <= 8192),
  author text NOT NULL CHECK (author IN ('agent', 'admin')),
  job_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (folder_id, version)
);

-- A written version never changes. A DELETE is allowed so that the repository can prune the versions older than the newest 50.
CREATE FUNCTION reject_chat_notes_versions_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'chat_notes_versions rows cannot be updated';
END;
$$;
CREATE TRIGGER chat_notes_versions_no_update
BEFORE UPDATE ON chat_notes_versions
FOR EACH ROW EXECUTE FUNCTION reject_chat_notes_versions_update();
