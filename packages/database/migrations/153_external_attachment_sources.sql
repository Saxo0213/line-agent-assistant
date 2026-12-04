-- Local official cache collection (docs/architecture/official-line-local-media-cache.md, phase 1).
-- Part 1: one source row for each External Monitor attachment that the collector checked.
CREATE TABLE external_attachment_sources (
  attachment_id uuid PRIMARY KEY REFERENCES attachments(attachment_id) ON DELETE CASCADE,
  account_id text NOT NULL,
  original_cache_path text,
  source_kind text CHECK (source_kind IN ('saved', 'original', 'thumbnail')),
  source_status text NOT NULL CHECK (source_status IN ('ready', 'not_cached', 'hmac_failed', 'key_missing', 'format_invalid')),
  checked_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Part 2: audit trigger. The audit action local_media_cache_extract and its five result codes join the trigger lists.
-- The trigger function is the newest one of this branch. This migration reads its definition and adds only these entries.
DO $$
DECLARE
  definition text := pg_get_functiondef('validate_operational_audit_insert()'::regprocedure);
  with_action text := replace(definition, '''bridge_message_verify'',', '''bridge_message_verify'',''local_media_cache_extract'',');
  updated text := replace(with_action, '''BRIDGE_VERIFY_IDENTITY_MATCH'',',
    '''BRIDGE_VERIFY_IDENTITY_MATCH'',''LOCAL_CACHE_READY'',''LOCAL_CACHE_NOT_CACHED'',''LOCAL_CACHE_HMAC_FAILED'',''LOCAL_CACHE_KEY_MISSING'',''LOCAL_CACHE_FORMAT_INVALID'',');
BEGIN
  IF with_action = definition THEN
    RAISE EXCEPTION 'action list of the audit trigger not found';
  END IF;
  IF updated = with_action THEN
    RAISE EXCEPTION 'result code list of the audit trigger not found';
  END IF;
  EXECUTE updated;
END;
$$;
