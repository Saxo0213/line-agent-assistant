-- Audit trigger: the audit action line_watchdog and the reason codes watchdog_relogin, watchdog_restart and watchdog_limit join the
-- whitelists of the audit trigger (LINE account self-check actions). The current function definition is read, two lists change, and
-- the function is created again with the same name and the same trigger binding. No table, column or row changes.
-- The check fails when a list is not found.
DO $$
DECLARE
  definition text := pg_get_functiondef('validate_operational_audit_insert()'::regprocedure);
  with_action text := replace(definition, '''community_member_grant_change'',', '''community_member_grant_change'',''line_watchdog'',');
  updated text := replace(with_action, '''auto_restart'',''unknown''', '''auto_restart'',''watchdog_relogin'',''watchdog_restart'',''watchdog_limit'',''unknown''');
BEGIN
  IF with_action = definition THEN
    RAISE EXCEPTION 'action list of the audit trigger not found';
  END IF;
  IF updated = with_action THEN
    RAISE EXCEPTION 'reason code list of the audit trigger not found';
  END IF;
  EXECUTE updated;
END;
$$;
