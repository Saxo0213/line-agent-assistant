-- agent_workers: the sub-agents (workers) of a main Agent job in a LINE direct chat (docs/architecture/agent-workers.md).
--   kind claude_subagent: a background sub-agent of the Claude CLI. The bridge registers it (external_id is the task id of the CLI).
--   kind app_worker: a worker job that the App runs (agent_jobs.source_type 'worker'; job_id names that job). The result goes to the main Agent
--     in a continuation job; report_state tracks that report (pending -> sent, or failed).
--   account_id, chat_type and chat_id are the report location: the same values as the parent job. The worker job itself has no account and no chat
--     (the account-less checks of migration 072 and 126 keep this), so the chat of a worker is read from this table.
-- agent_jobs.source_type gains 'worker'. A worker job is account-less like a schedule job and names its request id.
-- No audit trigger list covers this table. No data changes.

CREATE TABLE agent_workers (
  worker_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('claude_subagent', 'app_worker')),
  parent_job_id uuid NOT NULL REFERENCES agent_jobs(job_id) ON DELETE CASCADE,
  job_id uuid REFERENCES agent_jobs(job_id) ON DELETE SET NULL,
  external_id text,
  account_id text NOT NULL,
  chat_type text NOT NULL CHECK (chat_type IN ('direct', 'group', 'room')),
  chat_id text NOT NULL,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
  task text NOT NULL CHECK (char_length(task) BETWEEN 1 AND 4000),
  status text NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
  result_text text CHECK (result_text IS NULL OR char_length(result_text) <= 8000),
  failure_code text,
  report_state text CHECK (report_state IN ('pending', 'sent', 'failed')),
  report_job_id uuid REFERENCES agent_jobs(job_id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  ended_at timestamptz,
  -- An app_worker names its worker job; a claude_subagent names its CLI task id and has no worker job.
  CONSTRAINT agent_workers_kind_shape_check CHECK (
    (kind = 'app_worker' AND external_id IS NULL)
    OR (kind = 'claude_subagent' AND job_id IS NULL AND external_id IS NOT NULL AND result_text IS NULL AND report_state IS NULL AND report_job_id IS NULL))
);
CREATE INDEX agent_workers_parent_idx ON agent_workers (parent_job_id);
CREATE INDEX agent_workers_open_chat_idx ON agent_workers (account_id, chat_type, chat_id) WHERE status IN ('queued', 'running');
CREATE INDEX agent_workers_external_idx ON agent_workers (external_id) WHERE external_id IS NOT NULL;

-- Add 'worker' to the account-less source types, in the same four checks that migration 126 changed for 'task'.
ALTER TABLE agent_jobs DROP CONSTRAINT agent_jobs_source_type_check;
ALTER TABLE agent_jobs ADD CONSTRAINT agent_jobs_source_type_check CHECK (source_type IN ('line', 'ui', 'schedule', 'task', 'worker'));

ALTER TABLE agent_jobs DROP CONSTRAINT agent_jobs_source_shape_check;
ALTER TABLE agent_jobs ADD CONSTRAINT agent_jobs_source_shape_check CHECK (
  (source_type = 'line' AND source_message_id IS NOT NULL AND source_request_id IS NULL)
  OR (source_type IN ('ui', 'schedule', 'task', 'worker') AND source_message_id IS NULL AND source_request_id IS NOT NULL));

ALTER TABLE agent_jobs DROP CONSTRAINT agent_jobs_epoch_shape_check;
ALTER TABLE agent_jobs ADD CONSTRAINT agent_jobs_epoch_shape_check CHECK (
  (source_type = 'line' AND creation_epoch IS NOT NULL AND creation_epoch >= 0)
  OR (source_type IN ('ui', 'schedule', 'task', 'worker') AND creation_epoch IS NULL));

ALTER TABLE agent_jobs DROP CONSTRAINT agent_jobs_ui_account_less_check;
ALTER TABLE agent_jobs ADD CONSTRAINT agent_jobs_ui_account_less_check CHECK (
  (source_type IN ('ui', 'schedule', 'task', 'worker') AND account_id IS NULL AND chat_type IS NULL AND chat_id IS NULL)
  OR (source_type = 'line' AND account_id IS NOT NULL AND chat_type IS NOT NULL AND chat_id IS NOT NULL));

-- Idempotent enqueue per request id for worker jobs.
CREATE UNIQUE INDEX agent_jobs_worker_source_idx ON agent_jobs (source_request_id) WHERE source_type = 'worker';
