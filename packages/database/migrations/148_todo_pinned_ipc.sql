-- The todo pin gets one IPC action: the diagnostic ipcAction value setTodoPinned joins the trigger list.
-- The trigger function is the one of migration 138. This migration reads its definition and adds only the one ipcAction entry.
DO $$
DECLARE
  definition text := pg_get_functiondef('validate_operational_audit_insert()'::regprocedure);
  updated text := replace(definition, '''updateTodo'',''getTodoOpenCount''', '''updateTodo'',''setTodoPinned'',''getTodoOpenCount''');
BEGIN
  IF updated = definition THEN
    RAISE EXCEPTION 'ipcAction list of the audit trigger not found';
  END IF;
  EXECUTE updated;
END;
$$;
