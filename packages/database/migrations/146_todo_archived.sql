-- Archived todos (docs/design/group-todos.md sections 3 and 4): `archived` = no more work, kept for reference. It is a closed state (closed_at is set).
-- closed_at is NULL exactly for the states that are not closed: pending, open, skipped and merged.
ALTER TABLE todos DROP CONSTRAINT todos_status_check;
ALTER TABLE todos ADD CONSTRAINT todos_status_check CHECK (status IN ('pending', 'open', 'skipped', 'merged', 'done', 'dismissed', 'archived'));
