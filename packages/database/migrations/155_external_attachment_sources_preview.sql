-- Local official cache collection (docs/architecture/official-line-local-media-cache.md), preview sources.
-- Part 1: preview file columns, the thumb_ready status and the original_preview source kind.
ALTER TABLE external_attachment_sources
  ADD COLUMN thumbnail_relative_path text,
  ADD COLUMN thumbnail_sha256 text;

ALTER TABLE external_attachment_sources DROP CONSTRAINT IF EXISTS external_attachment_sources_source_kind_check;
ALTER TABLE external_attachment_sources ADD CONSTRAINT external_attachment_sources_source_kind_check
  CHECK (source_kind IN ('saved', 'original', 'original_preview', 'thumbnail'));

ALTER TABLE external_attachment_sources DROP CONSTRAINT IF EXISTS external_attachment_sources_source_status_check;
ALTER TABLE external_attachment_sources ADD CONSTRAINT external_attachment_sources_source_status_check
  CHECK (source_status IN ('ready', 'thumb_ready', 'not_cached', 'hmac_failed', 'key_missing', 'format_invalid'));

-- Part 2: audit trigger. The result code LOCAL_CACHE_THUMB_READY joins the trigger list.
-- This migration reads the live definition and adds only this entry.
DO $$
DECLARE
  definition text := pg_get_functiondef('validate_operational_audit_insert()'::regprocedure);
  updated text := replace(definition, '''LOCAL_CACHE_FORMAT_INVALID'',', '''LOCAL_CACHE_FORMAT_INVALID'',''LOCAL_CACHE_THUMB_READY'',');
BEGIN
  IF updated = definition THEN
    RAISE EXCEPTION 'result code list of the audit trigger not found';
  END IF;
  EXECUTE updated;
END;
$$;
