-- Distill of the conversation runtime (port of CliTalkAgent distill_turns). Schema only.
--
-- A distill reads the completed Turns of a chat (for the Agent room: the completed room jobs) that were not distilled yet, asks a background
-- read-only one-shot run (no MCP tools) for durable facts about the person, and the app saves the parsed facts as memories.
--
-- conversation_distilled_items: the position of the distill. One row for each Turn (kind 'turn', item_id = turn_id) or each room job (kind 'job',
--   item_id = job_id) that was handed to a distill run. A Turn or a job is distilled once: the row is written in the transaction that makes the run.
-- conversation_distill_runs: one row for each distill run. The run is a schedule-queue job (agent_jobs.source_type 'schedule', request id
--   'schedule:session-distill:<job_id>'; its own queue and one schedule slot). The row holds the memory principal (<accountId>:<mid>) and the
--   scope that the app uses when it saves the facts; the model never names them. handled_at is set when the app handled the end of the run
--   (the facts saved, or the failure audited), so a run is handled once and is never retried.
-- No audit trigger list covers these tables.
CREATE TABLE conversation_distilled_items (
  item_id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('turn', 'job')),
  distilled_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE conversation_distill_runs (
  job_id uuid PRIMARY KEY REFERENCES agent_jobs(job_id) ON DELETE CASCADE,
  principal_id text NOT NULL CHECK (char_length(principal_id) BETWEEN 1 AND 256),
  scope text NOT NULL DEFAULT 'general' CHECK (char_length(scope) BETWEEN 1 AND 64),
  created_at timestamptz NOT NULL DEFAULT now(),
  handled_at timestamptz
);
