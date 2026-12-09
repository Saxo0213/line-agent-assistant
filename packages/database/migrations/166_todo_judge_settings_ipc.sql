-- The todo judge settings get two IPC actions: the diagnostic ipcAction values getTodoJudgeSettings and setTodoJudgeSettings join the trigger list.
-- The two actions of migration 164 (listAgentMcpServerChats, setAgentMcpServerChats) join the list in the same replace.
-- This migration reads the live definition and adds only these four entries. No table, column or data changes.
DO $$
DECLARE
  definition text := pg_get_functiondef('validate_operational_audit_insert()'::regprocedure);
  updated text := replace(definition, '''setTodoAutoCapture'',', '''setTodoAutoCapture'',''getTodoJudgeSettings'',''setTodoJudgeSettings'',''listAgentMcpServerChats'',''setAgentMcpServerChats'',');
BEGIN
  IF updated = definition THEN
    RAISE EXCEPTION 'ipcAction list of the audit trigger not found';
  END IF;
  EXECUTE updated;
END;
$$;
