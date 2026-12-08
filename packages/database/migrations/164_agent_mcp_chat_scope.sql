-- MCP extension chat scope (docs/design/mcp-extension-chat-scope.md): a server can be loaded for the members of the chats it is bound to.
CREATE TABLE agent_mcp_server_chats (
  server_id uuid NOT NULL REFERENCES agent_mcp_servers(id) ON DELETE CASCADE,
  account_id text NOT NULL,
  chat_type text NOT NULL CHECK (chat_type IN ('direct', 'group', 'room')),
  chat_id text NOT NULL CHECK (chat_id <> ''),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (server_id, account_id, chat_type, chat_id)
);

-- Source entries that the startup detection already created once. A deleted server is not created again.
CREATE TABLE agent_mcp_import_seen (
  source text NOT NULL CHECK (source IN ('claude-code', 'claude-desktop', 'codex')),
  source_name text NOT NULL CHECK (source_name <> '' AND length(source_name) <= 256),
  imported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (source, source_name)
);

-- Binding changes are audited in the permission audit trail.
ALTER TABLE agent_permission_audit DROP CONSTRAINT agent_permission_audit_audit_kind_check;
ALTER TABLE agent_permission_audit ADD CONSTRAINT agent_permission_audit_audit_kind_check
  CHECK (audit_kind IN ('PERMISSION', 'EXECUTION_POLICY', 'ALLOWLIST', 'EXECUTION_APPROVAL', 'GLOBAL_PERMISSION_DEFAULT', 'PROJECT_FOLDER', 'MCP_EXTENSION'));
