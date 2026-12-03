-- Agent role binding, batch 2 (docs/design/agent-role-binding.md): an account id in a stored schedule or scope is an account
-- reference ('role:AGENT', 'role:PRIMARY_ADMIN', or the raw id of an account that has no role). A replacement of the Agent account
-- or of the Primary Admin account then needs no data rewrite.
--
-- Part 1: account reference of a live account id (same body as 138; same rule as toAccountRef in account-ref.ts).
CREATE OR REPLACE FUNCTION linejs_account_ref(p_account_id text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM agent_account_lineage l WHERE l.account_id = p_account_id)
      OR EXISTS (SELECT 1 FROM line_accounts a WHERE a.account_id = p_account_id AND a.product_role = 'AGENT') THEN 'role:AGENT'
    WHEN EXISTS (SELECT 1 FROM line_accounts a WHERE a.account_id = p_account_id AND a.product_role = 'PRIMARY_ADMIN') THEN 'role:PRIMARY_ADMIN'
    ELSE p_account_id
  END
$$;

-- Part 2: helper functions for the rewrite. They are dropped at the end of this file. A value that is already a reference
-- (for example 'role:AGENT') has no row in line_accounts, so it stays as it is and the rewrite can run again.
-- An object with a string accountId gets the reference in accountId. Any other value stays as it is.
CREATE FUNCTION linejs_ref_object(p_object jsonb) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN jsonb_typeof(p_object) = 'object' AND jsonb_typeof(p_object -> 'accountId') = 'string'
      THEN jsonb_set(p_object, '{accountId}', to_jsonb(linejs_account_ref(p_object ->> 'accountId')))
    ELSE p_object
  END
$$;

-- A jsonb array of objects: rewrite each element, then keep the first element of each key (p_key_fields) in the original order.
CREATE FUNCTION linejs_ref_list(p_list jsonb, p_key_fields text[]) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN jsonb_typeof(p_list) <> 'array' THEN p_list
    ELSE COALESCE((
      SELECT jsonb_agg(ranked.item ORDER BY ranked.ord)
      FROM (
        SELECT keyed.item, keyed.ord,
          row_number() OVER (PARTITION BY keyed.item_key ORDER BY keyed.ord) AS rn
        FROM (
          SELECT rewritten.item, rewritten.ord,
            (SELECT jsonb_agg(rewritten.item -> k ORDER BY k) FROM unnest(p_key_fields) AS k) AS item_key
          FROM (
            SELECT linejs_ref_object(e.value) AS item, e.ord FROM jsonb_array_elements(p_list) WITH ORDINALITY AS e(value, ord)
          ) rewritten
        ) keyed
      ) ranked
      WHERE ranked.rn = 1), '[]'::jsonb)
  END
$$;

-- The accountId fields inside a schedule task: the Agent action target, the sender and the mention members.
CREATE FUNCTION linejs_ref_task(p_task jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE
  result jsonb := p_task;
BEGIN
  IF jsonb_typeof(result #> '{actions,agent,target}') = 'object' THEN
    result := jsonb_set(result, '{actions,agent,target}', linejs_ref_object(result #> '{actions,agent,target}'));
  END IF;
  IF jsonb_typeof(result -> 'sender') = 'object' THEN
    result := jsonb_set(result, '{sender}', linejs_ref_object(result -> 'sender'));
  END IF;
  IF jsonb_typeof(result #> '{match,members}') = 'array' THEN
    result := jsonb_set(result, '{match,members}', linejs_ref_list(result #> '{match,members}', ARRAY['mid']));
  END IF;
  RETURN result;
END;
$$;

-- The delivery target of a schedule.
CREATE FUNCTION linejs_ref_delivery(p_delivery jsonb) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN jsonb_typeof(p_delivery -> 'target') = 'object'
      THEN jsonb_set(p_delivery, '{target}', linejs_ref_object(p_delivery -> 'target'))
    ELSE p_delivery
  END
$$;

-- An account scope (text array): references, no duplicates, first occurrence order. NULL stays NULL (full scope).
CREATE FUNCTION linejs_ref_scope(p_scope text[]) RETURNS text[] LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN p_scope IS NULL THEN NULL
    ELSE COALESCE((
      SELECT array_agg(scoped.ref ORDER BY scoped.first_ord)
      FROM (
        SELECT linejs_account_ref(u.item) AS ref, min(u.ord) AS first_ord
        FROM unnest(p_scope) WITH ORDINALITY AS u(item, ord)
        GROUP BY linejs_account_ref(u.item)
      ) scoped), ARRAY[]::text[])
  END
$$;

-- Part 3: rewrite the schedules (targets, delivery, task, external_account_scope) and the account scope of the queued and
-- running jobs. Jobs in any other state are history and keep their raw account ids. One audit row with the count of changed
-- rows (merged_count) and no ids.
DO $$
DECLARE
  schedules_changed bigint;
  jobs_changed bigint;
BEGIN
  WITH rewritten AS (
    SELECT s.schedule_id,
      linejs_ref_list(s.targets, ARRAY['accountId', 'chatType', 'chatId']) AS targets,
      linejs_ref_delivery(s.delivery) AS delivery,
      linejs_ref_task(s.task) AS task,
      linejs_ref_scope(s.external_account_scope) AS external_account_scope
    FROM agent_schedules s
  )
  UPDATE agent_schedules s
  SET targets = r.targets, delivery = r.delivery, task = r.task, external_account_scope = r.external_account_scope
  FROM rewritten r
  WHERE s.schedule_id = r.schedule_id
    AND (s.targets IS DISTINCT FROM r.targets OR s.delivery IS DISTINCT FROM r.delivery
      OR s.task IS DISTINCT FROM r.task OR s.external_account_scope IS DISTINCT FROM r.external_account_scope);
  GET DIAGNOSTICS schedules_changed = ROW_COUNT;

  UPDATE agent_jobs j
  SET mcp_account_scope = linejs_ref_scope(j.mcp_account_scope)
  WHERE j.status IN ('queued', 'running') AND j.mcp_account_scope IS NOT NULL
    AND j.mcp_account_scope IS DISTINCT FROM linejs_ref_scope(j.mcp_account_scope);
  GET DIAGNOSTICS jobs_changed = ROW_COUNT;

  IF schedules_changed + jobs_changed > 0 THEN
    INSERT INTO audit_logs (action, actor, details)
    VALUES ('agent_layer_migration', 'system', jsonb_build_object('phase', 'observed',
      'correlation_id', 'migration-139:schedules', 'merged_count', schedules_changed + jobs_changed));
  END IF;
END;
$$;

DROP FUNCTION linejs_ref_scope(text[]);
DROP FUNCTION linejs_ref_delivery(jsonb);
DROP FUNCTION linejs_ref_task(jsonb);
DROP FUNCTION linejs_ref_list(jsonb, text[]);
DROP FUNCTION linejs_ref_object(jsonb);
