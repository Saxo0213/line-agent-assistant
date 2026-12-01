-- Agent task notebook. Schema only.
--
-- One new table: agent_task_notes. A task has one entry per fact or decision (key -> value). The task Agent writes an entry when it
-- learns a fact or a decision is made. Every wake prompt of the task shows the full notebook. Entries go with the task (ON DELETE CASCADE).

CREATE TABLE agent_task_notes (
  task_id uuid NOT NULL REFERENCES agent_tasks(task_id) ON DELETE CASCADE,
  key text NOT NULL CHECK (char_length(key) BETWEEN 1 AND 80),
  value text NOT NULL CHECK (char_length(value) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (task_id, key)
);
