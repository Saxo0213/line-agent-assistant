-- Community (Square) permissions (docs/architecture/agent-community-receive.md, C2).
-- Part 1: the chat type check of the permission tables takes the value 'community'. The constraint names are the ones that PostgreSQL gave
-- when the column check was created (<table>_chat_type_check), as in 173. No other value and no row changes.
-- The scope checks of line_friend_whitelist_grants and line_friend_whitelist_audit (022) are not changed: a community member is never a
-- Talk MID, so the community authorization comes only from community_member_grants (part 2).
ALTER TABLE room_agent_policies DROP CONSTRAINT room_agent_policies_chat_type_check;
ALTER TABLE room_agent_policies ADD CONSTRAINT room_agent_policies_chat_type_check CHECK (chat_type IN ('group', 'room', 'community'));
ALTER TABLE room_activation_requests DROP CONSTRAINT room_activation_requests_chat_type_check;
ALTER TABLE room_activation_requests ADD CONSTRAINT room_activation_requests_chat_type_check CHECK (chat_type IN ('group', 'room', 'community'));
ALTER TABLE room_agent_grants DROP CONSTRAINT room_agent_grants_chat_type_check;
ALTER TABLE room_agent_grants ADD CONSTRAINT room_agent_grants_chat_type_check CHECK (chat_type IN ('group', 'room', 'community'));
ALTER TABLE room_activation_audit DROP CONSTRAINT room_activation_audit_chat_type_check;
ALTER TABLE room_activation_audit ADD CONSTRAINT room_activation_audit_chat_type_check CHECK (chat_type IN ('group', 'room', 'community'));
ALTER TABLE autoresponder_reply_effects DROP CONSTRAINT autoresponder_reply_effects_chat_type_check;
ALTER TABLE autoresponder_reply_effects ADD CONSTRAINT autoresponder_reply_effects_chat_type_check CHECK (chat_type IN ('group', 'room', 'community'));
ALTER TABLE chat_folders DROP CONSTRAINT chat_folders_chat_type_check;
ALTER TABLE chat_folders ADD CONSTRAINT chat_folders_chat_type_check CHECK (chat_type IN ('direct', 'group', 'room', 'community'));
ALTER TABLE agent_permission_rules DROP CONSTRAINT agent_permission_rules_chat_type_check;
ALTER TABLE agent_permission_rules ADD CONSTRAINT agent_permission_rules_chat_type_check
  CHECK (chat_type IS NULL OR chat_type IN ('direct', 'group', 'room', 'community'));
ALTER TABLE agent_permission_audit DROP CONSTRAINT agent_permission_audit_chat_type_check;
ALTER TABLE agent_permission_audit ADD CONSTRAINT agent_permission_audit_chat_type_check
  CHECK (chat_type IS NULL OR chat_type IN ('direct', 'group', 'room', 'community'));
ALTER TABLE room_free_mode DROP CONSTRAINT room_free_mode_chat_type_check;
ALTER TABLE room_free_mode ADD CONSTRAINT room_free_mode_chat_type_check CHECK (chat_type IN ('group', 'room', 'community'));
ALTER TABLE agent_project_folders DROP CONSTRAINT agent_project_folders_chat_type_check;
ALTER TABLE agent_project_folders ADD CONSTRAINT agent_project_folders_chat_type_check CHECK (chat_type IN ('direct', 'group', 'room', 'community'));
ALTER TABLE attachment_storage_settings DROP CONSTRAINT attachment_storage_settings_chat_type_check;
ALTER TABLE attachment_storage_settings ADD CONSTRAINT attachment_storage_settings_chat_type_check CHECK (chat_type IN ('direct', 'group', 'room', 'community'));
ALTER TABLE attachment_storage_jobs DROP CONSTRAINT attachment_storage_jobs_chat_type_check;
ALTER TABLE attachment_storage_jobs ADD CONSTRAINT attachment_storage_jobs_chat_type_check CHECK (chat_type IN ('direct', 'group', 'room', 'community'));
ALTER TABLE external_monitor_agent_receipts DROP CONSTRAINT external_monitor_agent_receipts_chat_type_check;
ALTER TABLE external_monitor_agent_receipts ADD CONSTRAINT external_monitor_agent_receipts_chat_type_check CHECK (chat_type IN ('direct', 'group', 'room', 'community'));
ALTER TABLE attachment_storage_folders DROP CONSTRAINT attachment_storage_folders_chat_type_check;
ALTER TABLE attachment_storage_folders ADD CONSTRAINT attachment_storage_folders_chat_type_check CHECK (chat_type IN ('direct', 'group', 'room', 'community'));
ALTER TABLE attachment_storage_classifications DROP CONSTRAINT attachment_storage_classifications_chat_type_check;
ALTER TABLE attachment_storage_classifications ADD CONSTRAINT attachment_storage_classifications_chat_type_check CHECK (chat_type IN ('direct', 'group', 'room', 'community'));
ALTER TABLE agent_group_admins DROP CONSTRAINT agent_group_admins_chat_type_check;
ALTER TABLE agent_group_admins ADD CONSTRAINT agent_group_admins_chat_type_check CHECK (chat_type IN ('group', 'room', 'community'));
ALTER TABLE agent_group_admin_audit DROP CONSTRAINT agent_group_admin_audit_chat_type_check;
ALTER TABLE agent_group_admin_audit ADD CONSTRAINT agent_group_admin_audit_chat_type_check CHECK (chat_type IN ('group', 'room', 'community'));
ALTER TABLE todos DROP CONSTRAINT todos_chat_type_check;
ALTER TABLE todos ADD CONSTRAINT todos_chat_type_check CHECK (chat_type IN ('group', 'room', 'community'));
ALTER TABLE command_scopes DROP CONSTRAINT command_scopes_chat_type_check;
ALTER TABLE command_scopes ADD CONSTRAINT command_scopes_chat_type_check CHECK (chat_type IN ('direct', 'group', 'room', 'community'));
ALTER TABLE agent_workers DROP CONSTRAINT agent_workers_chat_type_check;
ALTER TABLE agent_workers ADD CONSTRAINT agent_workers_chat_type_check CHECK (chat_type IN ('direct', 'group', 'room', 'community'));
ALTER TABLE agent_mcp_server_chats DROP CONSTRAINT agent_mcp_server_chats_chat_type_check;
ALTER TABLE agent_mcp_server_chats ADD CONSTRAINT agent_mcp_server_chats_chat_type_check CHECK (chat_type IN ('direct', 'group', 'room', 'community'));

-- Part 2: the member grant of one community. A community member (Square member MID p..., never a Talk MID) is authorized one by one.
-- role MEMBER: the member may use the Agent, like a group sender with an AGENT_USE grant of scope CHAT. level has the one value of that grant.
-- role PRIMARY_ADMIN: the member that the Primary Admin names as himself in this community; at most one ACTIVE row per account and community.
-- grant_id and version identify the grant in an Agent job (agent_jobs.direct_friend_grant_id and direct_friend_grant_version): version
-- grows on every change, so a job that was admitted under an older grant fails the admission re-check.
CREATE TABLE community_member_grants (
  account_id text NOT NULL REFERENCES line_accounts(account_id) ON DELETE CASCADE,
  square_mid text NOT NULL CHECK (square_mid ~ '^s[0-9a-f]{32}$'),
  member_mid text NOT NULL CHECK (member_mid ~ '^p[0-9a-f]{32}$'),
  grant_id uuid NOT NULL DEFAULT gen_random_uuid(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  role text NOT NULL CHECK (role IN ('MEMBER', 'PRIMARY_ADMIN')),
  level text NOT NULL CHECK (level = 'AGENT_USE'),
  status text NOT NULL CHECK (status IN ('ACTIVE', 'REVOKED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (account_id, square_mid, member_mid),
  UNIQUE (grant_id)
);
CREATE UNIQUE INDEX community_member_grants_one_primary_admin_idx
  ON community_member_grants (account_id, square_mid) WHERE role = 'PRIMARY_ADMIN' AND status = 'ACTIVE';

-- Part 3: the audit action community_member_grant_change and the diagnostic ipcAction values listCommunityMembers and
-- setCommunityMemberGrant join the lists of the audit trigger.
-- This reads the live definition and adds only these entries, as 172 did.
DO $$
DECLARE
  definition text := pg_get_functiondef('validate_operational_audit_insert()'::regprocedure);
  with_action text := replace(definition, '''acp_bot_settings_change'',', '''acp_bot_settings_change'',''community_member_grant_change'',');
  updated text := replace(with_action, '''acpBotReject'',', '''acpBotReject'',''listCommunityMembers'',''setCommunityMemberGrant'',');
BEGIN
  IF with_action = definition THEN
    RAISE EXCEPTION 'action list of the audit trigger not found';
  END IF;
  IF updated = with_action THEN
    RAISE EXCEPTION 'ipcAction list of the audit trigger not found';
  END IF;
  EXECUTE updated;
END;
$$;
