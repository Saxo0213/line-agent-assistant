-- An item of a send call that was skipped (after a failure, by a cancel or by a stop) gets one agent_line_sends row with status skipped.
-- Only the status check changes. No table, column or data changes.
ALTER TABLE agent_line_sends DROP CONSTRAINT IF EXISTS agent_line_sends_status_check;
ALTER TABLE agent_line_sends ADD CONSTRAINT agent_line_sends_status_check
  CHECK (status IN ('sent', 'failed', 'unknown', 'denied', 'skipped'));
