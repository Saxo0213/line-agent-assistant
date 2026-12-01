-- Agent judge of the automatic todo capture (docs/design/group-todos.md sections 2 and 3).
-- A captured message is `pending` until the judge decides: `open` (a todo) or `skipped` (not a todo). `judge_reason` holds the short reason.
-- Existing rows keep their status. closed_at is NULL exactly for the states that are not closed: pending, open and skipped.
ALTER TABLE todos DROP CONSTRAINT todos_status_check;
ALTER TABLE todos ADD CONSTRAINT todos_status_check CHECK (status IN ('pending', 'open', 'skipped', 'done', 'dismissed'));
ALTER TABLE todos DROP CONSTRAINT todos_closed_shape_check;
ALTER TABLE todos ADD CONSTRAINT todos_closed_shape_check CHECK ((status IN ('pending', 'open', 'skipped')) = (closed_at IS NULL));
ALTER TABLE todos ADD COLUMN judge_reason text CHECK (judge_reason IS NULL OR char_length(judge_reason) <= 300);
CREATE INDEX todos_pending_idx ON todos (created_at) WHERE status = 'pending';
CREATE INDEX todos_skipped_idx ON todos (created_at) WHERE status = 'skipped';
