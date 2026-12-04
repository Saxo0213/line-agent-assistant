-- Conversation Session, Buffer and Turn of a direct chat. Schema only.
--
-- New tables:
--   conversation_sessions: one active Session for each account and chat (unique while closed_at is NULL). It holds the state machine
--     state, context_version and the active job.
--   conversation_turns: one Turn is the group of messages that the Agent answers with one job.
--   conversation_messages: the state of one message inside a Session (pending, in_turn, ignored). The message text stays in messages.
--   conversation_events: the event log of a Session. The payload holds no message text and no MID.
-- New column: agent_jobs.turn_id points to the Turn of the job.
-- message_routes.action accepts the new value session.
-- No audit trigger list covers these tables.

CREATE TABLE conversation_sessions (
  session_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id text NOT NULL,
  chat_id text NOT NULL,
  state text NOT NULL DEFAULT 'idle'
    CHECK (state IN ('idle', 'collecting', 'queued', 'processing', 'responding', 'interrupting', 'suspended', 'closed')),
  context_version bigint NOT NULL DEFAULT 0,
  active_job_id uuid REFERENCES agent_jobs(job_id) ON DELETE SET NULL,
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  CONSTRAINT conversation_sessions_closed_check CHECK ((state = 'closed') = (closed_at IS NOT NULL))
);
CREATE UNIQUE INDEX conversation_sessions_active_idx ON conversation_sessions (account_id, chat_id) WHERE closed_at IS NULL;

CREATE TABLE conversation_turns (
  turn_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES conversation_sessions(session_id) ON DELETE CASCADE,
  stalled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversation_turns_session_idx ON conversation_turns (session_id);

-- The Turn that the Session works on now. A Turn is deleted only through the Session cascade.
ALTER TABLE conversation_sessions ADD COLUMN active_turn_id uuid REFERENCES conversation_turns(turn_id);

CREATE TABLE conversation_messages (
  session_id uuid NOT NULL REFERENCES conversation_sessions(session_id) ON DELETE CASCADE,
  message_id text NOT NULL,
  account_id text NOT NULL,
  chat_id text NOT NULL,
  kind text NOT NULL,
  occurred_at timestamptz NOT NULL,
  version bigint NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'in_turn', 'ignored')),
  turn_id uuid REFERENCES conversation_turns(turn_id),
  provider_override text CHECK (provider_override IN ('codex', 'claude')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, message_id),
  FOREIGN KEY (account_id, message_id) REFERENCES messages(account_id, message_id) ON DELETE CASCADE,
  CONSTRAINT conversation_messages_turn_check CHECK ((state = 'in_turn') = (turn_id IS NOT NULL))
);
-- One message belongs to one Session only: a message that /new ignored in a closed Session never enters the new Session.
CREATE UNIQUE INDEX conversation_messages_message_idx ON conversation_messages (account_id, message_id);
CREATE INDEX conversation_messages_state_idx ON conversation_messages (session_id, state, occurred_at);
CREATE INDEX conversation_messages_turn_idx ON conversation_messages (turn_id, occurred_at);

ALTER TABLE agent_jobs ADD COLUMN turn_id uuid REFERENCES conversation_turns(turn_id) ON DELETE SET NULL;
CREATE INDEX agent_jobs_turn_idx ON agent_jobs (turn_id) WHERE turn_id IS NOT NULL;

CREATE TABLE conversation_events (
  event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES conversation_sessions(session_id) ON DELETE CASCADE,
  type text NOT NULL,
  payload_version integer NOT NULL DEFAULT 1,
  payload jsonb NOT NULL DEFAULT '{}',
  idempotency_key text NOT NULL UNIQUE,
  job_id uuid,
  message_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversation_events_session_idx ON conversation_events (session_id, created_at);

-- message_routes.action: the CHECK of migration 003 (auto name message_routes_action_check) has no later change.
-- The new CHECK keeps ignore, prompt, stop, new and status, and adds session.
DO $$
DECLARE
  constraint_name text;
BEGIN
  FOR constraint_name IN
    SELECT con.conname FROM pg_constraint con
    WHERE con.conrelid = 'message_routes'::regclass AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%action%' AND pg_get_constraintdef(con.oid) LIKE '%prompt%'
  LOOP
    EXECUTE format('ALTER TABLE message_routes DROP CONSTRAINT %I', constraint_name);
  END LOOP;
END $$;

ALTER TABLE message_routes
  ADD CONSTRAINT message_routes_action_check
  CHECK (action IN ('ignore', 'prompt', 'stop', 'new', 'status', 'session'));
