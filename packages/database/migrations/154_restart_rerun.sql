-- Restart rerun of an interrupted Turn job (design 12-b, section restart). Schema only.
--
-- agent_jobs.restart_rerun_count: how many times the restart settle put this job back to queued after the app stopped while the job ran.
--   A job is rerun at most once: a second interruption ends the Turn as failed.
--   The column is added with DEFAULT 1, so every job that exists at the migration counts as already rerun and is never rerun: the audit rows of
--   these jobs have no job_id, so the effect-tool check cannot see their calls. The default is then set to 0 for the jobs that come after.
-- agent_jobs.send_tried_at: when the first send of a message to LINE started for this job (committed BEFORE the send, so a send that LINE
--   accepted before a crash still leaves the marker). A job with this marker is never rerun by the restart settle.
-- mcp_agent_audit.job_id: the Agent job that made an internal MCP call (NULL for a call without a job and for rows before this migration).
--   The restart settle reads it to find a job that called a tool with an effect outside the job. The table stays append-only.
ALTER TABLE agent_jobs ADD COLUMN restart_rerun_count integer NOT NULL DEFAULT 1 CHECK (restart_rerun_count >= 0);
ALTER TABLE agent_jobs ALTER COLUMN restart_rerun_count SET DEFAULT 0;
ALTER TABLE agent_jobs ADD COLUMN send_tried_at timestamptz;

ALTER TABLE mcp_agent_audit ADD COLUMN job_id uuid;
CREATE INDEX mcp_agent_audit_job_idx ON mcp_agent_audit (job_id) WHERE job_id IS NOT NULL;
