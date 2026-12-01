-- Agent tasks (docs/design/agent-tasks.md, section 2). Schema only.
--
-- 1. Six new tables: agent_tasks, agent_task_events, agent_task_triggers, agent_task_wakes, agent_task_sessions.
-- 2. agent_jobs gains source_type 'task' and a task_id column. A task job is NOT a room job and NOT a schedule job: it has its
--    own queue and its own single running slot (design 8-7), and it never reads or writes an agent_sessions row (its session
--    is in agent_task_sessions, design 8-1). Like a schedule job it has no LINE account or chat (NULL account_id / chat_type /
--    chat_id) and no creation epoch. It is identified by source_request_id, unique among task jobs.

-- ---- agent_tasks ----
CREATE TABLE agent_tasks (
  task_id uuid PRIMARY KEY,
  number integer GENERATED ALWAYS AS IDENTITY UNIQUE,
  status text NOT NULL CHECK (status IN ('planned', 'working', 'waiting', 'needs_you', 'done', 'canceled')),
  goal text NOT NULL CHECK (char_length(goal) <= 200),
  done_means text CHECK (char_length(done_means) <= 2000),
  limits text CHECK (char_length(limits) <= 2000),
  requirement_rev integer NOT NULL DEFAULT 1,
  stage_note text CHECK (char_length(stage_note) <= 2000),
  stage_at timestamptz,
  status_line text CHECK (char_length(status_line) <= 200),
  next_wake_at timestamptz,
  last_activity_at timestamptz NOT NULL,
  deadline_at timestamptz NOT NULL,
  close_outcome text CHECK (close_outcome IN ('done', 'refused', 'blocked', 'canceled')),
  close_note text CHECK (char_length(close_note) <= 8000),
  closed_at timestamptz,
  report_state text NOT NULL DEFAULT 'none' CHECK (report_state IN ('none', 'pending', 'sent', 'failed')),
  provider text NOT NULL CHECK (provider IN ('codex', 'claude')),
  wake_count integer NOT NULL DEFAULT 0,
  created_by_job uuid,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  -- close_outcome and closed_at are set exactly when the task is done or canceled.
  CONSTRAINT agent_tasks_close_shape_check CHECK (
    (status IN ('done', 'canceled') AND close_outcome IS NOT NULL AND closed_at IS NOT NULL)
    OR (status NOT IN ('done', 'canceled') AND close_outcome IS NULL AND closed_at IS NULL))
);
CREATE INDEX agent_tasks_status_activity_idx ON agent_tasks (status, last_activity_at DESC);

-- ---- agent_task_events ----
CREATE TABLE agent_task_events (
  event_id bigserial PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES agent_tasks(task_id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('made', 'edited', 'status', 'stage', 'asked', 'answered', 'trigger', 'wake', 'closed')),
  actor jsonb NOT NULL,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL
);
CREATE INDEX agent_task_events_task_idx ON agent_task_events (task_id, event_id);

-- ---- agent_task_triggers ----
CREATE TABLE agent_task_triggers (
  trigger_id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES agent_tasks(task_id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('message', 'timer', 'recurring', 'deadline')),
  enabled boolean NOT NULL DEFAULT true,
  note text CHECK (char_length(note) <= 200),
  filter jsonb,
  due_at timestamptz,
  recurrence jsonb,
  next_fire_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  -- Each kind-specific column is set only for its own kind.
  CONSTRAINT agent_task_triggers_filter_kind_check CHECK (kind = 'message' OR filter IS NULL),
  CONSTRAINT agent_task_triggers_due_kind_check CHECK (kind IN ('timer', 'deadline') OR due_at IS NULL),
  CONSTRAINT agent_task_triggers_recurrence_kind_check CHECK (kind = 'recurring' OR (recurrence IS NULL AND next_fire_at IS NULL))
);
CREATE INDEX agent_task_triggers_task_idx ON agent_task_triggers (task_id);
-- One deadline trigger per task.
CREATE UNIQUE INDEX agent_task_triggers_one_deadline_idx ON agent_task_triggers (task_id) WHERE kind = 'deadline';

-- ---- agent_task_wakes ----
CREATE TABLE agent_task_wakes (
  wake_id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES agent_tasks(task_id) ON DELETE CASCADE,
  trigger_id uuid REFERENCES agent_task_triggers(trigger_id) ON DELETE SET NULL,
  reason text NOT NULL CHECK (reason IN ('created', 'message', 'timer', 'recurring', 'deadline', 'answer', 'requirement')),
  payload jsonb NOT NULL DEFAULT '[]'::jsonb,
  state text NOT NULL CHECK (state IN ('open', 'submitted', 'done', 'skipped_overlap', 'failed')),
  job_id uuid,
  error text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX agent_task_wakes_task_idx ON agent_task_wakes (task_id, created_at DESC);
-- At most one open wake per task: a later event joins the open wake.
CREATE UNIQUE INDEX agent_task_wakes_one_open_idx ON agent_task_wakes (task_id) WHERE state = 'open';

-- ---- agent_task_sessions ----
CREATE TABLE agent_task_sessions (
  task_id uuid PRIMARY KEY REFERENCES agent_tasks(task_id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('codex', 'claude')),
  external_session_id text,
  generation integer NOT NULL DEFAULT 0 CHECK (generation >= 0),
  updated_at timestamptz NOT NULL
);

-- ---- agent_jobs ----
-- No ON DELETE action: a task is never deleted, and its jobs stay as history.
ALTER TABLE agent_jobs ADD COLUMN task_id uuid NULL REFERENCES agent_tasks(task_id);

ALTER TABLE agent_jobs DROP CONSTRAINT agent_jobs_source_type_check;
ALTER TABLE agent_jobs ADD CONSTRAINT agent_jobs_source_type_check CHECK (source_type IN ('line', 'ui', 'schedule', 'task'));

-- 072: a LINE job names its message; a UI, schedule or task job names its request id.
ALTER TABLE agent_jobs DROP CONSTRAINT agent_jobs_source_shape_check;
ALTER TABLE agent_jobs ADD CONSTRAINT agent_jobs_source_shape_check CHECK (
  (source_type = 'line' AND source_message_id IS NOT NULL AND source_request_id IS NULL)
  OR (source_type IN ('ui', 'schedule', 'task') AND source_message_id IS NULL AND source_request_id IS NOT NULL));

-- 072: only LINE jobs carry a control epoch.
ALTER TABLE agent_jobs DROP CONSTRAINT agent_jobs_epoch_shape_check;
ALTER TABLE agent_jobs ADD CONSTRAINT agent_jobs_epoch_shape_check CHECK (
  (source_type = 'line' AND creation_epoch IS NOT NULL AND creation_epoch >= 0)
  OR (source_type IN ('ui', 'schedule', 'task') AND creation_epoch IS NULL));

-- 072: UI and schedule jobs are account-less; task jobs are account-less too.
ALTER TABLE agent_jobs DROP CONSTRAINT agent_jobs_ui_account_less_check;
ALTER TABLE agent_jobs ADD CONSTRAINT agent_jobs_ui_account_less_check CHECK (
  (source_type IN ('ui', 'schedule', 'task') AND account_id IS NULL AND chat_type IS NULL AND chat_id IS NULL)
  OR (source_type = 'line' AND account_id IS NOT NULL AND chat_type IS NOT NULL AND chat_id IS NOT NULL));

-- A task job names its task. Every other source type has no task.
ALTER TABLE agent_jobs ADD CONSTRAINT agent_jobs_task_shape_check CHECK (
  (source_type = 'task' AND task_id IS NOT NULL)
  OR (source_type <> 'task' AND task_id IS NULL));

-- Idempotent enqueue per request id, one running task job at a time (design 8-7), the task queue head and the task history.
CREATE UNIQUE INDEX agent_jobs_task_source_idx ON agent_jobs (source_request_id) WHERE source_type = 'task';
CREATE UNIQUE INDEX agent_jobs_one_running_task_idx ON agent_jobs ((true)) WHERE source_type = 'task' AND status = 'running';
CREATE INDEX agent_jobs_task_queue_head_idx ON agent_jobs (queue_position) WHERE source_type = 'task' AND status = 'queued';
CREATE INDEX agent_jobs_task_history_idx ON agent_jobs (task_id, created_at DESC, job_id DESC) WHERE source_type = 'task';
