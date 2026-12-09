-- ACP external bot (docs/architecture/acp-bots.md): audit whitelist.
-- The audit actions acp_bot_start, acp_bot_stop, acp_bot_turn and acp_bot_permission, the diagnostic ipcAction values acpBotList, acpBotSave,
-- acpBotDelete, acpBotTest, acpBotStop, acpBotApprove and acpBotReject, and the six ACP error codes join the lists of the audit trigger.
-- This migration reads the live definition and adds only these entries. No table, column or data changes.
DO $$
DECLARE
  definition text := pg_get_functiondef('validate_operational_audit_insert()'::regprocedure);
  with_action text := replace(definition, '''external_import_purge'',', '''external_import_purge'',''acp_bot_start'',''acp_bot_stop'',''acp_bot_turn'',''acp_bot_permission'',');
  with_ipc text := replace(with_action, '''externalImportCancel'',', '''externalImportCancel'',''acpBotList'',''acpBotSave'',''acpBotDelete'',''acpBotTest'',''acpBotStop'',''acpBotApprove'',''acpBotReject'',');
  updated text := replace(with_ipc, '''LINE_RELATION_ADD_NOT_PREMIUM'')', '''LINE_RELATION_ADD_NOT_PREMIUM'',''ACP_SPAWN_FAILED'',''ACP_PROTOCOL_ERROR'',''ACP_AUTH_REQUIRED'',''ACP_TURN_TIMEOUT'',''ACP_PROCESS_EXITED'',''ACP_CANCELLED'')');
BEGIN
  IF with_action = definition THEN
    RAISE EXCEPTION 'action list of the audit trigger not found';
  END IF;
  IF with_ipc = with_action THEN
    RAISE EXCEPTION 'ipcAction list of the audit trigger not found';
  END IF;
  IF updated = with_ipc THEN
    RAISE EXCEPTION 'error code list of the audit trigger not found';
  END IF;
  EXECUTE updated;
END;
$$;
