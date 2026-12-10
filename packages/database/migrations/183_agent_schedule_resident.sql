-- Resident process option of an Agent schedule (docs/architecture/agent-schedules.md).
-- resident = true: the runs of the schedule share one resident provider process. resident_restart_hours (1..168) is the process age
-- at which the next run starts a new process. Only an Agent task (custom, summary, keyword_digest) with provider claude or agy and a
-- recurrence that is not `once` can be resident.
-- Existing rows get resident = false and no restart hours. The schedule repository checks the limit of 5 enabled resident schedules under an advisory lock.
ALTER TABLE agent_schedules
  ADD COLUMN resident boolean NOT NULL DEFAULT false,
  ADD COLUMN resident_restart_hours integer;
ALTER TABLE agent_schedules ADD CONSTRAINT agent_schedules_resident_hours_check CHECK (
  (resident = false AND resident_restart_hours IS NULL)
  OR (resident = true AND resident_restart_hours BETWEEN 1 AND 168));
ALTER TABLE agent_schedules ADD CONSTRAINT agent_schedules_resident_scope_check CHECK (
  resident = false
  OR (provider IN ('claude', 'agy') AND task->>'type' IN ('custom', 'summary', 'keyword_digest') AND recurrence_kind <> 'once'));
