-- agent_attachment_waits: the attachments that an Agent job is still waiting for (the file was not ready when the job started, or read_message_attachment
--   started its download). When the attachment is ready, expired, or failed with its automatic retries used up, and the last job of the continuation chain
--   of the job has ended, ONE continuation job delivers the file (reply context: file download follow-up).
--   handled_at and continuation_job_id are written in the same transaction that inserts the continuation job (enqueueContinuation, kind 'attachment'), so
--   a row is handled once, also after a restart, and no continuation job exists without its rows. A row of a cancelled chain is only marked handled.
--   The continuation job reads its files from the rows that name it in continuation_job_id, so the file copy follows the rules of the reply context.
CREATE TABLE agent_attachment_waits (
  job_id uuid NOT NULL REFERENCES agent_jobs(job_id) ON DELETE CASCADE,
  attachment_id uuid NOT NULL REFERENCES attachments(attachment_id) ON DELETE CASCADE,
  registered_at timestamptz NOT NULL DEFAULT now(),
  handled_at timestamptz,
  continuation_job_id uuid REFERENCES agent_jobs(job_id) ON DELETE SET NULL,
  PRIMARY KEY (job_id, attachment_id)
);
CREATE INDEX agent_attachment_waits_open_idx ON agent_attachment_waits (attachment_id) WHERE handled_at IS NULL;
CREATE INDEX agent_attachment_waits_continuation_idx ON agent_attachment_waits (continuation_job_id) WHERE continuation_job_id IS NOT NULL;
