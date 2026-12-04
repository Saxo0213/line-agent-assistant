-- Applied commands and supplied messages of the Conversation runtime (design 12-b and 13). Schema only.
--
-- command_scopes: the "applied" record of a LINE `/stop` or `/new` message (direct, group and room chats). A command is handled in the ordered lane of
--   its chat, after the messages before it. Its application is ONE transaction (queue lock, Session lock, provider sessions, jobs): it cancels the jobs
--   of the chat in the database, changes the Session state (and raises the generation for `/new`), and inserts this row with the ids of the jobs that it
--   cancelled. A row exists only after the application. A retry of a command that has a row only stops the recorded jobs physically and acknowledges;
--   it cancels and closes nothing. A command without a row has not been applied yet (it is still pending, or it is from before the upgrade).
--   The table is kept small on purpose: no target is written at ingest, because the command applies at its place in the order.
-- job_supplied_messages: the Turn messages (message_id and version) that were given to the provider in one job. A job that continues a Turn on the
--   same provider session attaches only the Turn messages that no earlier job of that provider session supplied.
CREATE TABLE command_scopes (
  account_id text NOT NULL,
  message_id text NOT NULL,
  chat_type text NOT NULL CHECK (chat_type IN ('direct', 'group', 'room')),
  chat_id text NOT NULL,
  command text NOT NULL CHECK (command IN ('stop', 'new')),
  job_ids uuid[] NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, message_id),
  FOREIGN KEY (account_id, message_id) REFERENCES messages(account_id, message_id) ON DELETE CASCADE
);

CREATE TABLE job_supplied_messages (
  job_id uuid NOT NULL REFERENCES agent_jobs(job_id) ON DELETE CASCADE,
  message_id text NOT NULL,
  version bigint NOT NULL,
  PRIMARY KEY (job_id, message_id, version)
);
