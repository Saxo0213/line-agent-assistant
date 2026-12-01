-- Group admin: the Primary Admin names one whitelisted member as group admin of one group or room.
-- This migration only adds tables. It does not change any existing table, column or row.
CREATE TABLE agent_group_admins (
  account_id text NOT NULL REFERENCES line_accounts(account_id) ON DELETE CASCADE,
  chat_type text NOT NULL CHECK (chat_type IN ('group', 'room')),
  chat_id text NOT NULL CHECK (length(chat_id) > 0),
  member_mid text NOT NULL CHECK (length(member_mid) > 0),
  state text NOT NULL CHECK (state IN ('ACTIVE', 'REVOKED')),
  -- One counter per (account, chat, member). It grows on every change and is used as the expected version.
  version bigint NOT NULL CHECK (version > 0),
  actor text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  CHECK ((state = 'ACTIVE' AND revoked_at IS NULL) OR (state = 'REVOKED' AND revoked_at IS NOT NULL))
);

-- One ACTIVE row for each (account, chat, member). The row is updated in place, so the key is also the lookup index.
CREATE UNIQUE INDEX agent_group_admins_one_active_idx
  ON agent_group_admins (account_id, chat_type, chat_id, member_mid) WHERE state = 'ACTIVE';
CREATE INDEX agent_group_admins_account_idx
  ON agent_group_admins (account_id) WHERE state = 'ACTIVE';

-- Append-only audit of every change, in the same style as line_friend_whitelist_audit.
CREATE TABLE agent_group_admin_audit (
  audit_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id text NOT NULL,
  chat_type text NOT NULL CHECK (chat_type IN ('group', 'room')),
  chat_id text NOT NULL,
  member_mid text NOT NULL,
  old_state text CHECK (old_state IN ('ACTIVE', 'REVOKED')),
  new_state text NOT NULL CHECK (new_state IN ('ACTIVE', 'REVOKED')),
  version bigint NOT NULL CHECK (version > 0),
  actor text,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION reject_agent_group_admin_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'agent_group_admin_audit is append-only';
END;
$$;
CREATE TRIGGER agent_group_admin_audit_append_only
BEFORE UPDATE OR DELETE ON agent_group_admin_audit
FOR EACH ROW EXECUTE FUNCTION reject_agent_group_admin_audit_mutation();
