-- ACP external bot (docs/architecture/acp-bots.md): audit whitelist for a content change of a bot.
-- The audit action acp_bot_settings_change joins the action list of the audit trigger.
-- This migration reads the live definition and adds only this entry. No table, column or data changes.
DO $$
DECLARE
  definition text := pg_get_functiondef('validate_operational_audit_insert()'::regprocedure);
  updated text := replace(definition, '''acp_bot_permission'',', '''acp_bot_permission'',''acp_bot_settings_change'',');
BEGIN
  IF updated = definition THEN
    RAISE EXCEPTION 'action list of the audit trigger not found';
  END IF;
  EXECUTE updated;
END;
$$;
