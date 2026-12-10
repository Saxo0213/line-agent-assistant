-- A new_messages program schedule can be resident when at least one rule says llm (docs/architecture/agent-schedules.md).
-- Replaces the scope CHECK of migration 183: provider claude or agy, recurrence that is not `once`, and a task that is an Agent task
-- (custom, summary, keyword_digest) or a new_messages task with a rule whose `then` is `llm`. No data changes.
ALTER TABLE agent_schedules DROP CONSTRAINT agent_schedules_resident_scope_check;
ALTER TABLE agent_schedules ADD CONSTRAINT agent_schedules_resident_scope_check CHECK (
  resident = false
  OR (provider IN ('claude', 'agy')
    AND recurrence_kind <> 'once'
    AND (task->>'type' IN ('custom', 'summary', 'keyword_digest')
      OR (task->>'type' = 'new_messages'
        AND jsonb_path_exists(task, '$.rules[*] ? (@.then == "llm")')))));
