-- Community (Square) chats in agent state (docs/architecture/agent-community-receive.md, C1).
-- The chat type check of seven tables takes the value 'community'. The constraint names are the ones that PostgreSQL gave
-- when the column check was created (<table>_chat_type_check): 002 for agent_sessions, agent_jobs and agent_deliveries,
-- 017 for line_mutation_intents, line_inbox_events and line_dispatch_outbox, 052 for agent_line_sends (the same naming as
-- 032 and 035 used for conversations, messages and attachments). No other value and no row changes.
ALTER TABLE agent_sessions DROP CONSTRAINT agent_sessions_chat_type_check;
ALTER TABLE agent_sessions ADD CONSTRAINT agent_sessions_chat_type_check
  CHECK (chat_type IN ('direct', 'group', 'room', 'community'));
ALTER TABLE agent_jobs DROP CONSTRAINT agent_jobs_chat_type_check;
ALTER TABLE agent_jobs ADD CONSTRAINT agent_jobs_chat_type_check
  CHECK (chat_type IN ('direct', 'group', 'room', 'community'));
ALTER TABLE agent_deliveries DROP CONSTRAINT agent_deliveries_chat_type_check;
ALTER TABLE agent_deliveries ADD CONSTRAINT agent_deliveries_chat_type_check
  CHECK (chat_type IN ('direct', 'group', 'room', 'community'));
ALTER TABLE line_mutation_intents DROP CONSTRAINT line_mutation_intents_chat_type_check;
ALTER TABLE line_mutation_intents ADD CONSTRAINT line_mutation_intents_chat_type_check
  CHECK (chat_type IN ('direct', 'group', 'room', 'community'));
ALTER TABLE line_inbox_events DROP CONSTRAINT line_inbox_events_chat_type_check;
ALTER TABLE line_inbox_events ADD CONSTRAINT line_inbox_events_chat_type_check
  CHECK (chat_type IN ('direct', 'group', 'room', 'community'));
ALTER TABLE line_dispatch_outbox DROP CONSTRAINT line_dispatch_outbox_chat_type_check;
ALTER TABLE line_dispatch_outbox ADD CONSTRAINT line_dispatch_outbox_chat_type_check
  CHECK (chat_type IN ('direct', 'group', 'room', 'community'));
ALTER TABLE agent_line_sends DROP CONSTRAINT agent_line_sends_chat_type_check;
ALTER TABLE agent_line_sends ADD CONSTRAINT agent_line_sends_chat_type_check
  CHECK (chat_type IN ('direct', 'group', 'room', 'community'));

-- The own member of an account in each community it is in: the Agent's own Square member MID (p...) per community (s...).
-- Main writes it from the getSquareChat read of the worker. C2 uses it to match an own mention.
CREATE TABLE community_own_members (
  account_id text NOT NULL REFERENCES line_accounts(account_id) ON DELETE CASCADE,
  square_mid text NOT NULL CHECK (square_mid ~ '^s[0-9a-f]{32}$'),
  own_member_mid text NOT NULL CHECK (own_member_mid ~ '^p[0-9a-f]{32}$'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, square_mid)
);
