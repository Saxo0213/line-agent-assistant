-- Agent proposals for MCP servers (docs/architecture/agent-mcp-extensions.md, section "Agent 申請新增").
-- The Agent proposes; the Primary Admin approves. A proposal never holds a secret value: env_keys and header_keys are key names only.

CREATE TABLE agent_mcp_server_proposals (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('add', 'update', 'remove')),
  name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,39}$' AND name <> 'linejs' AND name NOT LIKE 'claude\_ai%'),
  transport text CHECK (transport IS NULL OR transport IN ('stdio', 'http')),
  command text CHECK (command IS NULL OR length(command) <= 1024),
  args jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(args) = 'array' AND jsonb_array_length(args) <= 64),
  url text CHECK (url IS NULL OR length(url) <= 2048),
  env_keys jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(env_keys) = 'array' AND jsonb_array_length(env_keys) <= 64),
  header_keys jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(header_keys) = 'array' AND jsonb_array_length(header_keys) <= 64),
  providers jsonb NOT NULL DEFAULT '["claude","codex"]'::jsonb
    CHECK (jsonb_typeof(providers) = 'array' AND jsonb_array_length(providers) BETWEEN 1 AND 2),
  purpose text NOT NULL DEFAULT '' CHECK (length(purpose) <= 1000),
  source_url text CHECK (source_url IS NULL OR length(source_url) <= 2048),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'awaiting_secrets', 'failed')),
  requested_by text NOT NULL CHECK (requested_by <> '' AND length(requested_by) <= 256),
  request_account_id text,
  request_chat_type text CHECK (request_chat_type IS NULL OR request_chat_type IN ('direct', 'group', 'room', 'community')),
  request_chat_id text,
  -- The server that an update or a removal aims at, as it was when the proposal was made. No foreign key: a deleted server must not erase the identity.
  target_server_id uuid,
  server_id uuid REFERENCES agent_mcp_servers(id) ON DELETE SET NULL,
  error_code text CHECK (error_code IS NULL OR length(error_code) <= 64),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '24 hours'),
  decided_at timestamptz,
  -- The request chat is all or nothing.
  CHECK ((request_account_id IS NULL AND request_chat_type IS NULL AND request_chat_id IS NULL)
    OR (request_account_id IS NOT NULL AND request_chat_type IS NOT NULL AND request_chat_id IS NOT NULL AND request_chat_id <> '')),
  -- A removal carries only the name. An add or update carries a full definition of one transport.
  CHECK (
    (kind = 'remove' AND transport IS NULL AND command IS NULL AND url IS NULL
      AND args = '[]'::jsonb AND env_keys = '[]'::jsonb AND header_keys = '[]'::jsonb)
    OR (kind IN ('add', 'update') AND (
      (transport = 'stdio' AND command IS NOT NULL AND url IS NULL AND header_keys = '[]'::jsonb)
      OR (transport = 'http' AND url IS NOT NULL AND command IS NULL AND args = '[]'::jsonb AND env_keys = '[]'::jsonb)))
  ),
  -- A pending proposal is undecided; every other status has a decision time.
  CHECK ((status = 'pending' AND decided_at IS NULL) OR (status <> 'pending' AND decided_at IS NOT NULL)),
  CHECK ((kind = 'add' AND target_server_id IS NULL) OR (kind IN ('update', 'remove') AND target_server_id IS NOT NULL)),
  CHECK (expires_at > created_at)
);

-- One pending proposal for each server name.
CREATE UNIQUE INDEX agent_mcp_server_proposals_pending_name_idx ON agent_mcp_server_proposals (name) WHERE status = 'pending';
CREATE INDEX agent_mcp_server_proposals_created_idx ON agent_mcp_server_proposals (created_at DESC);

-- A server that an approved proposal wrote has the source 'agent'.
ALTER TABLE agent_mcp_servers DROP CONSTRAINT agent_mcp_servers_source_check;
ALTER TABLE agent_mcp_servers ADD CONSTRAINT agent_mcp_servers_source_check
  CHECK (source IN ('manual', 'claude-code', 'claude-desktop', 'codex', 'agent'));
