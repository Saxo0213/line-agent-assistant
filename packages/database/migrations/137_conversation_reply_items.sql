-- Reply plan of a direct-chat Agent job. Schema only.
--
-- One new table: conversation_reply_items. Before the Agent answers a LINE message with more than one point, it lists the points
-- (tool reply_plan). Each row is one point. The Agent sends the answer of one point with reply_item (status answered) or gives a reason
-- with reply_item_skip (status skipped). At the end of the job the app checks the rows: a point that is still open is sent to the same
-- chat as one follow-up turn, and the point that stays open after that gets the status carried.
-- send_tried_at is set before the send of an answer. A job with a row that has it has a LINE side effect and is never replayed.
-- Rows go with the job (ON DELETE CASCADE). No audit trigger list covers this table.

CREATE TABLE conversation_reply_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES agent_jobs(job_id) ON DELETE CASCADE,
  account_id text NOT NULL,
  chat_id text NOT NULL,
  seq integer NOT NULL CHECK (seq >= 1),
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 80),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'skipped', 'carried')),
  reason text CHECK (reason IS NULL OR char_length(reason) BETWEEN 1 AND 200),
  send_tried_at timestamptz,
  answered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversation_reply_items_job_idx ON conversation_reply_items (job_id, seq);
