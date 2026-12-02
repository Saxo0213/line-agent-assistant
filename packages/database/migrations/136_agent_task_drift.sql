-- Agent task drift (a waited person who moved on or forgot the open question). Schema only.
--
-- 1. agent_task_wakes.reason gains 'drift'.
-- 2. agent_task_triggers gains drift_state: none (no drift seen), pending (the person moved on, the moment was bad, the wake waits for a good
--    moment), woken (a drift wake was added). The state goes back to none when the task sets the trigger again.
-- 3. One new table: agent_task_message_judgments. One row for each task that a judged message belongs to. The Jev judge decides
--    reply, related_info, forgot_pending, forgot_woken or unrelated. A related_info row is shown to the task at its next run (consumed).
--    A task keeps at most 200 rows (the repository deletes the older rows on insert). Rows go with the task (ON DELETE CASCADE).

ALTER TABLE agent_task_wakes DROP CONSTRAINT agent_task_wakes_reason_check;
ALTER TABLE agent_task_wakes ADD CONSTRAINT agent_task_wakes_reason_check CHECK (
  reason IN ('created', 'message', 'timer', 'recurring', 'deadline', 'answer', 'requirement', 'drift'));

ALTER TABLE agent_task_triggers ADD COLUMN drift_state text NOT NULL DEFAULT 'none' CHECK (drift_state IN ('none', 'pending', 'woken'));

CREATE TABLE agent_task_message_judgments (
  judgment_id bigserial PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES agent_tasks(task_id) ON DELETE CASCADE,
  account_id text NOT NULL,
  chat_type text NOT NULL,
  chat_id text NOT NULL,
  message_id text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('reply', 'related_info', 'forgot_pending', 'forgot_woken', 'unrelated')),
  reply_probability real NOT NULL DEFAULT 0,
  forgot_probability real NOT NULL DEFAULT 0,
  moment_good real,
  consumed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL
);
CREATE INDEX agent_task_message_judgments_task_idx ON agent_task_message_judgments (task_id, created_at DESC);
