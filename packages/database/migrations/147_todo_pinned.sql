-- Pinned todos (docs/design/group-todos.md sections 3 and 4): `pinned_at` is the time of the pin. NULL means that the todo is not pinned.
-- Only an open todo is pinned. A change to a closed status clears the pin. The retention cleanup never deletes a pinned todo.
ALTER TABLE todos ADD COLUMN pinned_at timestamptz;
