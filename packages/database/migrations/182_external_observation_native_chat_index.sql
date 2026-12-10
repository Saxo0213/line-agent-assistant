CREATE INDEX IF NOT EXISTS external_source_observations_native_chat_idx
  ON external_source_observations (source_id, generation, ((normalized_payload->>'nativeConversationId')));
