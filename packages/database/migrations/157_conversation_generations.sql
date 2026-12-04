-- Generations, mid-turn verdicts and plan dependencies of a direct-chat Session (P2 interrupt). Schema only.
--
-- New table conversation_generations: one generation is one run of the Agent for a job. A job has at most one active generation.
--   A REPLAN ends a generation with status replanned and starts the next one for the same job.
--   base_version is context_version at the start. absorbed_version is the highest message version that the generation has read.
-- New column conversation_messages.mid_turn_verdict: the result of the judge for a message that came while a Turn ran.
--   queue is the result for a low probability, an unavailable judge or a timeout.
-- New column conversation_reply_items.depends_on (the seq values of the points that a point waits for) and the new status dropped.
-- No audit trigger list covers these tables. No data changes.

CREATE TABLE conversation_generations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  session_id uuid NOT NULL REFERENCES conversation_sessions(session_id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES agent_jobs(job_id) ON DELETE CASCADE,
  turn_id uuid NOT NULL REFERENCES conversation_turns(turn_id) ON DELETE CASCADE,
  base_version integer NOT NULL,
  absorbed_version integer NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'completed', 'replanned', 'cancelled', 'failed')),
  end_reason text,
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz
);
CREATE INDEX conversation_generations_job_idx ON conversation_generations (job_id, seq);
CREATE UNIQUE INDEX conversation_generations_active_idx ON conversation_generations (job_id) WHERE status = 'active';

ALTER TABLE conversation_messages
  ADD COLUMN mid_turn_verdict text CHECK (mid_turn_verdict IN ('supplement', 'redirect', 'stop', 'new_topic', 'ack', 'queue'));

-- The status CHECK of migration 137 has the automatic name conversation_reply_items_status_check. The new CHECK keeps open, answered,
-- skipped and carried, and adds dropped.
ALTER TABLE conversation_reply_items DROP CONSTRAINT conversation_reply_items_status_check;
ALTER TABLE conversation_reply_items
  ADD CONSTRAINT conversation_reply_items_status_check
  CHECK (status IN ('open', 'answered', 'skipped', 'carried', 'dropped'));
ALTER TABLE conversation_reply_items ADD COLUMN depends_on integer[] NOT NULL DEFAULT '{}';
