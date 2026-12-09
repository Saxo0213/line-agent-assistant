-- AGY provider (docs/architecture/agy-provider.md, G2).
-- The provider check of twelve tables takes the value 'agy'. The constraint names are the ones that PostgreSQL gave when the column check
-- was created (<table>_<column>_check). Account sources (agent_account_sources) stay on claude and codex: AGY has no account sources.
-- The audit trigger whitelist of the diagnostic provider takes 'agy' too. No row changes.
ALTER TABLE agent_chat_settings DROP CONSTRAINT agent_chat_settings_default_provider_check;
ALTER TABLE agent_chat_settings ADD CONSTRAINT agent_chat_settings_default_provider_check
  CHECK (default_provider IS NULL OR default_provider IN ('codex', 'claude', 'agy'));
ALTER TABLE agent_jobs DROP CONSTRAINT agent_jobs_provider_check;
ALTER TABLE agent_jobs ADD CONSTRAINT agent_jobs_provider_check CHECK (provider IN ('codex', 'claude', 'agy'));
ALTER TABLE agent_schedules DROP CONSTRAINT agent_schedules_provider_check;
ALTER TABLE agent_schedules ADD CONSTRAINT agent_schedules_provider_check CHECK (provider IN ('codex', 'claude', 'agy'));
ALTER TABLE agent_session_routes DROP CONSTRAINT agent_session_routes_previous_provider_check;
ALTER TABLE agent_session_routes ADD CONSTRAINT agent_session_routes_previous_provider_check
  CHECK (previous_provider IS NULL OR previous_provider IN ('claude', 'codex', 'agy'));
ALTER TABLE agent_session_routes DROP CONSTRAINT agent_session_routes_provider_check;
ALTER TABLE agent_session_routes ADD CONSTRAINT agent_session_routes_provider_check CHECK (provider IN ('claude', 'codex', 'agy'));
ALTER TABLE agent_sessions DROP CONSTRAINT agent_sessions_provider_check;
ALTER TABLE agent_sessions ADD CONSTRAINT agent_sessions_provider_check CHECK (provider IN ('codex', 'claude', 'agy'));
ALTER TABLE agent_task_sessions DROP CONSTRAINT agent_task_sessions_provider_check;
ALTER TABLE agent_task_sessions ADD CONSTRAINT agent_task_sessions_provider_check CHECK (provider IN ('codex', 'claude', 'agy'));
ALTER TABLE agent_tasks DROP CONSTRAINT agent_tasks_provider_check;
ALTER TABLE agent_tasks ADD CONSTRAINT agent_tasks_provider_check CHECK (provider IN ('codex', 'claude', 'agy'));
ALTER TABLE conversation_messages DROP CONSTRAINT conversation_messages_provider_override_check;
ALTER TABLE conversation_messages ADD CONSTRAINT conversation_messages_provider_override_check CHECK (provider_override IN ('codex', 'claude', 'agy'));
ALTER TABLE conversations DROP CONSTRAINT conversations_default_provider_check;
ALTER TABLE conversations ADD CONSTRAINT conversations_default_provider_check CHECK (default_provider IN ('codex', 'claude', 'agy'));
ALTER TABLE message_routes DROP CONSTRAINT message_routes_provider_check;
ALTER TABLE message_routes ADD CONSTRAINT message_routes_provider_check CHECK (provider IN ('codex', 'claude', 'agy'));
ALTER TABLE provider_quota_state DROP CONSTRAINT provider_quota_state_provider_check;
ALTER TABLE provider_quota_state ADD CONSTRAINT provider_quota_state_provider_check CHECK (provider IN ('claude', 'codex', 'agy'));

-- Audit trigger: the whitelist of the diagnostic provider. The function body of the current definition is read, one line changes, and the
-- function is created again with the same name and the same trigger binding. The check fails when the line is not found.
DO $$
DECLARE
  definition text;
  changed text;
BEGIN
  SELECT pg_get_functiondef('validate_operational_audit_insert()'::regprocedure) INTO definition;
  changed := replace(definition, $old$->>'provider' NOT IN ('codex','claude'), true)$old$, $new$->>'provider' NOT IN ('codex','claude','agy'), true)$new$);
  IF changed = definition THEN
    RAISE EXCEPTION 'diagnostic provider whitelist line not found';
  END IF;
  EXECUTE changed;
END
$$;
