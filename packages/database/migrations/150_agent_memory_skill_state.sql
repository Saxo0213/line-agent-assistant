-- Dialogue State, memory and skills of the conversation runtime. Schema only.
--
-- New tables:
--   conversation_states: one row for each Session. It holds the understanding of the conversation (topic, intent, facts, open questions).
--   agent_memories: facts, preferences and decisions of one person (principal). A memory belongs to one principal only.
--   agent_skills: steps and notes (how to do a task) of one person. A seed skill has no owner and is read-only for every person.
--   agent_skill_backups: a full copy of a skill that was archived. The copy is written before the archive.
-- conversation_sessions.suspend_requested: the Agent asks to pause the Session after the turn.
-- principal_id and owner_principal_id have one text form: <accountId>:<mid>. No log and no event holds the MID.
-- No audit trigger list covers these tables.

-- New column: set_session_state sets suspend_requested. The end-of-turn code reads and clears it (consumeSuspendRequest) and moves the
-- Session to suspended (no pending message) or collecting (pending messages).
ALTER TABLE conversation_sessions ADD COLUMN suspend_requested boolean NOT NULL DEFAULT false;

CREATE TABLE conversation_states (
  session_id uuid PRIMARY KEY REFERENCES conversation_sessions(session_id) ON DELETE CASCADE,
  current_topic text CHECK (current_topic IS NULL OR char_length(current_topic) <= 200),
  active_intent text CHECK (active_intent IS NULL OR char_length(active_intent) <= 200),
  pending_intents jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(pending_intents) = 'array'),
  conversation_goal text CHECK (conversation_goal IS NULL OR char_length(conversation_goal) <= 300),
  user_context text CHECK (user_context IS NULL OR char_length(user_context) <= 500),
  unresolved_questions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(unresolved_questions) = 'array'),
  confirmed_facts jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(confirmed_facts) = 'array'),
  recent_context text CHECK (recent_context IS NULL OR char_length(recent_context) <= 1000),
  interaction_state jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(interaction_state) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE agent_memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  principal_id text NOT NULL CHECK (char_length(principal_id) BETWEEN 1 AND 256),
  scope text NOT NULL DEFAULT 'general' CHECK (char_length(scope) BETWEEN 1 AND 64),
  visibility text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'archived')),
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 500),
  tags text[] NOT NULL DEFAULT '{}',
  source text NOT NULL DEFAULT 'chat' CHECK (source IN ('chat', 'session-distill')),
  trust_score double precision NOT NULL DEFAULT 0.5 CHECK (trust_score >= 0 AND trust_score <= 1),
  helpful_count integer NOT NULL DEFAULT 0 CHECK (helpful_count >= 0),
  retrieval_count integer NOT NULL DEFAULT 0 CHECK (retrieval_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_memories_principal_idx ON agent_memories (principal_id, visibility, created_at DESC);

CREATE TABLE agent_skills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_principal_id text CHECK (owner_principal_id IS NULL OR char_length(owner_principal_id) BETWEEN 1 AND 256),
  name text NOT NULL CHECK (char_length(name) <= 64 AND name ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  description text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 300),
  content text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 4000),
  enabled boolean NOT NULL DEFAULT true,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'stale', 'archived')),
  pinned boolean NOT NULL DEFAULT false,
  created_by text NOT NULL CHECK (created_by IN ('seed', 'user', 'agent')),
  use_count integer NOT NULL DEFAULT 0 CHECK (use_count >= 0),
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_skills_seed_check CHECK ((created_by = 'seed') = (owner_principal_id IS NULL))
);
-- The name is unique inside one owner. The expression also covers the seed rows (owner NULL).
CREATE UNIQUE INDEX agent_skills_owner_name_idx ON agent_skills (COALESCE(owner_principal_id, ''), name);

CREATE TABLE agent_skill_backups (
  backup_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  skill_id uuid NOT NULL,
  owner_principal_id text,
  name text NOT NULL,
  description text NOT NULL,
  content text NOT NULL,
  backed_up_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_skill_backups_skill_idx ON agent_skill_backups (skill_id, backed_up_at);
