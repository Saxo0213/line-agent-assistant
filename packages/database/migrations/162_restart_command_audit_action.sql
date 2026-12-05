-- The audit action restart_command (the LINE command /restart) joins the action list of the audit trigger.
-- This migration reads the live definition and adds only this entry. No table, column or data changes.
DO $$
DECLARE
  definition text := pg_get_functiondef('validate_operational_audit_insert()'::regprocedure);
  updated text := replace(definition, '''local_media_cache_extract'',', '''local_media_cache_extract'',''restart_command'',');
BEGIN
  IF updated = definition THEN
    RAISE EXCEPTION 'action list of the audit trigger not found';
  END IF;
  EXECUTE updated;
END;
$$;
