-- OAuth login of http MCP servers (docs/architecture/agent-mcp-extensions.md, section "OAuth 登入").
-- `auth` says how an http server signs in: 'headers' (the stored headers, as before) or 'oauth' (the Main OAuth client; the tokens and the
-- client registration are sealed inside secrets_cipher, never in a column). Only an http server can use 'oauth'.
ALTER TABLE agent_mcp_servers ADD COLUMN auth text NOT NULL DEFAULT 'headers' CHECK (auth IN ('headers', 'oauth'));
ALTER TABLE agent_mcp_servers ADD CONSTRAINT agent_mcp_servers_oauth_http_check CHECK (auth = 'headers' OR transport = 'http');

-- The diagnostic ipcAction values loginAgentMcpServer and confirmAgentMcpServer join the trigger list.
-- This part reads the live definition and adds only the entries that are missing. No table, column or data changes.
DO $$
DECLARE
  definition text := pg_get_functiondef('validate_operational_audit_insert()'::regprocedure);
  updated text := definition;
BEGIN
  IF position('''loginAgentMcpServer''' IN updated) = 0 THEN
    updated := replace(updated, '''setAgentMcpServerChats'',', '''setAgentMcpServerChats'',''loginAgentMcpServer'',');
  END IF;
  IF position('''confirmAgentMcpServer''' IN updated) = 0 THEN
    updated := replace(updated, '''setAgentMcpServerChats'',', '''setAgentMcpServerChats'',''confirmAgentMcpServer'',');
  END IF;
  IF updated = definition AND (position('''loginAgentMcpServer''' IN definition) = 0 OR position('''confirmAgentMcpServer''' IN definition) = 0) THEN
    RAISE EXCEPTION 'ipcAction list of the audit trigger not found';
  END IF;
  IF updated <> definition THEN
    EXECUTE updated;
  END IF;
END;
$$;
