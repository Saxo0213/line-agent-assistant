-- Community thread (Square thread) chats in agent state (docs/architecture/agent-community-receive.md, C4).
-- A thread message is stored as chat type 'thread' (chat id = thread MID). Its permissions come from the community chat that holds it:
-- the thread conversation row carries native_metadata.communityId (copied from the community chat), so every grant query that joins
-- community_member_grants by conversations.native_metadata->>'communityId' works for a thread row too.
-- The chat type check of the tables that an Agent job of a thread writes takes the value 'thread'. The constraint names are the ones
-- that 173 (agent_sessions .. agent_line_sends) and 174 (agent_workers) set. No other value and no row changes.
-- Tables that a thread job reaches through the community chat (autoresponder_reply_effects, room_free_mode, agent_mcp_server_chats,
-- command_scopes, todos, chat_folders and the permission tables) keep their check: the code writes the community chat key there.
ALTER TABLE agent_sessions DROP CONSTRAINT agent_sessions_chat_type_check;
ALTER TABLE agent_sessions ADD CONSTRAINT agent_sessions_chat_type_check
  CHECK (chat_type IN ('direct', 'group', 'room', 'community', 'thread'));
ALTER TABLE agent_jobs DROP CONSTRAINT agent_jobs_chat_type_check;
ALTER TABLE agent_jobs ADD CONSTRAINT agent_jobs_chat_type_check
  CHECK (chat_type IN ('direct', 'group', 'room', 'community', 'thread'));
ALTER TABLE agent_deliveries DROP CONSTRAINT agent_deliveries_chat_type_check;
ALTER TABLE agent_deliveries ADD CONSTRAINT agent_deliveries_chat_type_check
  CHECK (chat_type IN ('direct', 'group', 'room', 'community', 'thread'));
ALTER TABLE line_mutation_intents DROP CONSTRAINT line_mutation_intents_chat_type_check;
ALTER TABLE line_mutation_intents ADD CONSTRAINT line_mutation_intents_chat_type_check
  CHECK (chat_type IN ('direct', 'group', 'room', 'community', 'thread'));
ALTER TABLE line_inbox_events DROP CONSTRAINT line_inbox_events_chat_type_check;
ALTER TABLE line_inbox_events ADD CONSTRAINT line_inbox_events_chat_type_check
  CHECK (chat_type IN ('direct', 'group', 'room', 'community', 'thread'));
ALTER TABLE line_dispatch_outbox DROP CONSTRAINT line_dispatch_outbox_chat_type_check;
ALTER TABLE line_dispatch_outbox ADD CONSTRAINT line_dispatch_outbox_chat_type_check
  CHECK (chat_type IN ('direct', 'group', 'room', 'community', 'thread'));
ALTER TABLE agent_line_sends DROP CONSTRAINT agent_line_sends_chat_type_check;
ALTER TABLE agent_line_sends ADD CONSTRAINT agent_line_sends_chat_type_check
  CHECK (chat_type IN ('direct', 'group', 'room', 'community', 'thread'));
ALTER TABLE agent_workers DROP CONSTRAINT agent_workers_chat_type_check;
ALTER TABLE agent_workers ADD CONSTRAINT agent_workers_chat_type_check
  CHECK (chat_type IN ('direct', 'group', 'room', 'community', 'thread'));
