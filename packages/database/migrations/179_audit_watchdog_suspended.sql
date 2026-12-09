-- Audit trigger: the reason code watchdog_suspended (the LINE self-check skips an account whose worker suspended itself) joins the
-- reason code whitelist of the audit trigger. The current function definition is read, one list changes, and the function is created
-- again with the same name and the same trigger binding. No table, column or row changes.
-- The check fails when the list is not found.
DO $$
DECLARE
  definition text := pg_get_functiondef('validate_operational_audit_insert()'::regprocedure);
  updated text := replace(definition, '''watchdog_limit'',''unknown''', '''watchdog_limit'',''watchdog_suspended'',''unknown''');
BEGIN
  IF updated = definition THEN
    RAISE EXCEPTION 'reason code list of the audit trigger not found';
  END IF;
  EXECUTE updated;
END;
$$;
