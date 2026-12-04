-- Local vector retrieval of memory (step P4). Schema only.
--
-- agent_memories.embedding: the unit-length vector of the memory text (model multilingual-e5-small, 384 numbers).
-- The app computes it on the local machine. NULL means "not computed yet": a background pass fills it later, and search uses the
-- word similarity for that row until then.
-- agent_memories.embedding_model: the model that made the vector. Search uses a vector only when this name equals the current model.
-- pgvector is not installed and the database locale is C, so the app computes the cosine itself.
ALTER TABLE agent_memories
  ADD COLUMN embedding real[],
  ADD COLUMN embedding_model text,
  ADD CONSTRAINT agent_memories_embedding_check CHECK (embedding IS NULL OR (embedding_model IS NOT NULL AND array_length(embedding, 1) > 0));
-- The background pass reads the rows that have no vector.
CREATE INDEX agent_memories_embedding_missing_idx ON agent_memories (created_at) WHERE embedding IS NULL;
