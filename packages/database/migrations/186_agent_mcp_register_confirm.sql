-- Agent registration of MCP servers (docs/architecture/agent-mcp-extensions.md, section "Agent 登記").
-- The Agent saves a server like the Settings manual add; the Primary Admin confirms it before it is enabled.
-- The proposal table of migration 185 is empty in production and the proposal flow is removed.

DROP TABLE agent_mcp_server_proposals;

-- A server that the Agent saved or changed waits here until the Primary Admin confirms it. It is never enabled while it waits.
ALTER TABLE agent_mcp_servers ADD COLUMN awaiting_confirmation boolean NOT NULL DEFAULT false;
ALTER TABLE agent_mcp_servers ADD CONSTRAINT agent_mcp_servers_awaiting_disabled_check
  CHECK (awaiting_confirmation = false OR enabled = false);
