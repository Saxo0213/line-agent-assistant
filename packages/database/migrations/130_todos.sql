-- Group todo list (docs/design/group-todos.md).
-- A todo is a message of a group or room that needs the Primary Admin. It is local data only.
-- The unique index keeps one todo for each message: a group message has the same id on the Agent account and on the Primary Admin account.
CREATE TABLE todos (
  todo_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id text NOT NULL REFERENCES line_accounts(account_id) ON DELETE CASCADE,
  chat_type text NOT NULL CHECK (chat_type IN ('group', 'room')),
  chat_id text NOT NULL,
  source_message_id text,
  sender_id text,
  source text NOT NULL CHECK (source IN ('mention', 'reply', 'rule', 'agent', 'admin')),
  schedule_id uuid REFERENCES agent_schedules(schedule_id) ON DELETE SET NULL,
  job_id uuid,
  text text NOT NULL CHECK (char_length(text) <= 500),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dismissed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  closed_at timestamptz,
  -- closed_at is set exactly when the todo is closed.
  CONSTRAINT todos_closed_shape_check CHECK ((status = 'open') = (closed_at IS NULL))
);

CREATE UNIQUE INDEX todos_source_message_idx ON todos (chat_type, chat_id, source_message_id) WHERE source_message_id IS NOT NULL;
CREATE INDEX todos_status_created_idx ON todos (status, created_at DESC);
CREATE INDEX todos_closed_idx ON todos (closed_at) WHERE closed_at IS NOT NULL;
