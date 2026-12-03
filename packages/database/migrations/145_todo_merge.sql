-- Merge of todos that ask for the same matter (docs/design/group-todos.md sections 2 and 3).
-- A `merged` todo points to the todo that holds the group (`merged_into`). It is never listed and never counted. It goes away with the group.
-- closed_at is NULL exactly for the states that are not closed: pending, open, skipped and merged.
ALTER TABLE todos DROP CONSTRAINT todos_status_check;
ALTER TABLE todos ADD CONSTRAINT todos_status_check CHECK (status IN ('pending', 'open', 'skipped', 'merged', 'done', 'dismissed'));
ALTER TABLE todos DROP CONSTRAINT todos_closed_shape_check;
ALTER TABLE todos ADD CONSTRAINT todos_closed_shape_check CHECK ((status IN ('pending', 'open', 'skipped', 'merged')) = (closed_at IS NULL));
ALTER TABLE todos ADD COLUMN merged_into uuid REFERENCES todos(todo_id) ON DELETE CASCADE;
ALTER TABLE todos ADD CONSTRAINT todos_merged_shape_check CHECK ((status = 'merged') = (merged_into IS NOT NULL) AND merged_into IS DISTINCT FROM todo_id);
CREATE INDEX todos_merged_into_idx ON todos (merged_into) WHERE merged_into IS NOT NULL;
-- The merge step looks for the newest open todo of one sender in one chat.
CREATE INDEX todos_open_sender_idx ON todos (chat_type, chat_id, sender_id, created_at DESC) WHERE status = 'open';
