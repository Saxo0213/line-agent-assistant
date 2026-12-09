-- Audit trigger: the reason code auto_restart joins the whitelist of reason codes (worker_start after an automatic worker restart).
-- The current function definition is read, one list changes, and the function is created again with the same name and the same trigger
-- binding. No table, column or row changes. The check fails when the list is not found.
DO $$
DECLARE
  definition text;
  changed text;
BEGIN
  SELECT pg_get_functiondef('validate_operational_audit_insert()'::regprocedure) INTO definition;
  changed := replace(definition, '''provider_status'',''unknown''', '''provider_status'',''auto_restart'',''unknown''');
  IF changed = definition THEN
    RAISE EXCEPTION 'reason code whitelist of the audit trigger not found';
  END IF;
  EXECUTE changed;
END
$$;
