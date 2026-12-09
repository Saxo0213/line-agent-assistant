-- Primary Admin first import: cancel (docs/architecture/primary-admin-history-import.md).
-- The audit action external_import_purge and the diagnostic ipcAction value externalImportCancel join the lists of the audit trigger.
-- This migration reads the live definition and adds only these two entries. No table, column or data changes.
DO $$
DECLARE
  definition text := pg_get_functiondef('validate_operational_audit_insert()'::regprocedure);
  with_action text := replace(definition, '''local_media_cache_extract'',', '''local_media_cache_extract'',''external_import_purge'',');
  updated text := replace(with_action, '''setTodoAutoCapture'',', '''setTodoAutoCapture'',''externalImportCancel'',');
BEGIN
  IF with_action = definition THEN
    RAISE EXCEPTION 'action list of the audit trigger not found';
  END IF;
  IF updated = with_action THEN
    RAISE EXCEPTION 'ipcAction list of the audit trigger not found';
  END IF;
  EXECUTE updated;
END;
$$;
