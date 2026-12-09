-- ACP external bot (docs/architecture/acp-bots.md): registry, one session per bot, turn queue, bot messages, permission requests.
-- Design: a pending change request of an approved bot is held in the nullable jsonb column acp_bots.pending_change (one open request per bot).
-- Design: acp_bot_turns and acp_bot_messages keep bot_id and bot_name without a foreign key to acp_bots, so a deleted bot keeps its turns.
-- Token tool scopes: mcp_agent_tokens.tool_scopes has a structure check only (migration 057, no name list), so register_acp_bot and
-- get_acp_bot_registration need no change in the database.

CREATE FUNCTION acp_bot_text_array_valid(items text[], max_items integer, max_chars integer, min_items integer)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT COALESCE(array_ndims(items) = 1 OR cardinality(items) = 0, false)
    AND COALESCE(cardinality(items) BETWEEN min_items AND max_items, false)
    AND NOT EXISTS (
      SELECT 1 FROM unnest(items) AS item(value)
      WHERE value IS NULL OR char_length(value) NOT BETWEEN 1 AND max_chars
    );
$$;

CREATE TABLE acp_bots (
  bot_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- name is stored in NFC form. name_key is the NFC, lower-case form that the application computes. It is unique.
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 24 AND name = normalize(name, NFC) AND name !~ '[\s@＠ 　]'),
  name_key text NOT NULL CHECK (char_length(name_key) BETWEEN 1 AND 96 AND name_key !~ '[\s@＠ 　]'),
  description text CHECK (description IS NULL OR char_length(description) BETWEEN 1 AND 200),
  command text NOT NULL CHECK (char_length(command) BETWEEN 1 AND 1024 AND command ~ '^([A-Za-z]:[\\/]|\\\\|/)' AND command ~* '\.exe$'),
  args text[] NOT NULL DEFAULT '{}'::text[] CHECK (acp_bot_text_array_valid(args, 64, 1024, 0)),
  cwd text NOT NULL CHECK (char_length(cwd) BETWEEN 1 AND 1024 AND cwd ~ '^([A-Za-z]:[\\/]|\\\\|/)'),
  mcp_tool_scopes text[] NOT NULL DEFAULT '{}'::text[] CHECK (acp_bot_text_array_valid(mcp_tool_scopes, 64, 128, 0)),
  permission_allow text[] NOT NULL DEFAULT '{}'::text[] CHECK (
    acp_bot_text_array_valid(permission_allow, 9, 16, 0)
    AND permission_allow <@ ARRAY['read','edit','delete','move','search','execute','think','fetch','other']::text[]
  ),
  idle_minutes integer NOT NULL DEFAULT 30 CHECK (idle_minutes BETWEEN 1 AND 240),
  turn_timeout_minutes integer NOT NULL DEFAULT 30 CHECK (turn_timeout_minutes BETWEEN 1 AND 120),
  enabled boolean NOT NULL DEFAULT false,
  approval text NOT NULL DEFAULT 'approved' CHECK (approval IN ('approved', 'pending', 'rejected')),
  -- Principal of the MCP token that registered the bot. NULL for a bot that the administrator added in the settings page.
  registered_by text CHECK (registered_by IS NULL OR char_length(btrim(registered_by)) BETWEEN 1 AND 128),
  -- The new content of an approved bot, waiting for approval. Keys: name, description, command, args, cwd, mcpToolScopes, permissionAllow.
  pending_change jsonb CHECK (pending_change IS NULL OR jsonb_typeof(pending_change) = 'object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- A bot that is not approved never runs.
  CHECK (approval = 'approved' OR enabled = false),
  -- A change request belongs to an approved bot that an MCP token registered.
  CHECK (pending_change IS NULL OR (approval = 'approved' AND registered_by IS NOT NULL))
);
CREATE UNIQUE INDEX acp_bots_name_key_idx ON acp_bots (name_key);
CREATE INDEX acp_bots_approval_idx ON acp_bots (approval) WHERE approval = 'pending' OR pending_change IS NOT NULL;

-- One resumable session per bot. The row goes away with the bot.
CREATE TABLE acp_bot_sessions (
  bot_id uuid PRIMARY KEY REFERENCES acp_bots(bot_id) ON DELETE CASCADE,
  acp_session_id text NOT NULL CHECK (char_length(acp_session_id) BETWEEN 1 AND 256),
  load_supported boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Every message that a bot receives is one turn. The table is also the queue. The rows stay after the bot is deleted.
CREATE TABLE acp_bot_turns (
  turn_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  bot_id uuid NOT NULL,
  bot_name text NOT NULL CHECK (char_length(bot_name) BETWEEN 1 AND 24),
  inbound_message_id text NOT NULL UNIQUE CHECK (char_length(inbound_message_id) BETWEEN 1 AND 256),
  prompt_text text NOT NULL CHECK (char_length(prompt_text) <= 100000),
  attachment_ids text[] NOT NULL DEFAULT '{}'::text[] CHECK (acp_bot_text_array_valid(attachment_ids, 64, 256, 0)),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  stop_reason text CHECK (stop_reason IS NULL OR stop_reason IN ('end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled')),
  result_text text CHECK (result_text IS NULL OR char_length(result_text) <= 1000000),
  error_code text CHECK (error_code IS NULL OR (
    char_length(error_code) <= 100
    AND error_code ~ '^ACP_(SPAWN_FAILED|PROTOCOL_ERROR|AUTH_REQUIRED|TURN_TIMEOUT|PROCESS_EXITED|CANCELLED)(:[A-Za-z0-9_.-]{1,64})?$'
  )),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  ended_at timestamptz,
  CHECK (
    (status = 'queued' AND started_at IS NULL AND ended_at IS NULL)
    OR (status = 'running' AND started_at IS NOT NULL AND ended_at IS NULL)
    OR (status IN ('completed', 'failed', 'cancelled') AND ended_at IS NOT NULL)
  ),
  CHECK (status <> 'failed' OR error_code IS NOT NULL),
  CHECK (status <> 'completed' OR error_code IS NULL)
);
-- One running turn per bot at most.
CREATE UNIQUE INDEX acp_bot_turns_one_running_idx ON acp_bot_turns (bot_id) WHERE status = 'running';
CREATE INDEX acp_bot_turns_queue_idx ON acp_bot_turns (bot_id, created_at, seq) WHERE status IN ('queued', 'running');

-- The LINE messages that bot replies produced. A quote of one of them routes to the bot.
CREATE TABLE acp_bot_messages (
  account_id text NOT NULL CHECK (char_length(account_id) BETWEEN 1 AND 256),
  line_message_id text NOT NULL CHECK (char_length(line_message_id) BETWEEN 1 AND 256),
  bot_id uuid NOT NULL,
  turn_id uuid NOT NULL REFERENCES acp_bot_turns(turn_id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (account_id, line_message_id)
);
CREATE INDEX acp_bot_messages_turn_idx ON acp_bot_messages (turn_id);

CREATE TABLE acp_bot_permission_requests (
  request_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  turn_id uuid NOT NULL REFERENCES acp_bot_turns(turn_id),
  tool_call_id text NOT NULL CHECK (char_length(tool_call_id) BETWEEN 1 AND 256),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 500),
  kind text NOT NULL CHECK (kind IN ('read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'other')),
  -- Array of {optionId, name, kind} as the agent gave them.
  options jsonb NOT NULL CHECK (jsonb_typeof(options) = 'array' AND jsonb_array_length(options) BETWEEN 1 AND 16),
  account_id text NOT NULL CHECK (char_length(account_id) BETWEEN 1 AND 256),
  line_message_id text CHECK (line_message_id IS NULL OR char_length(line_message_id) BETWEEN 1 AND 256),
  decision text CHECK (decision IS NULL OR decision IN ('allow_once', 'allow_always', 'reject_once', 'reject_always', 'cancelled')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  decided_at timestamptz,
  CHECK ((decision IS NULL) = (decided_at IS NULL))
);
CREATE UNIQUE INDEX acp_bot_permission_requests_message_idx ON acp_bot_permission_requests (account_id, line_message_id) WHERE line_message_id IS NOT NULL;
CREATE INDEX acp_bot_permission_requests_open_idx ON acp_bot_permission_requests (turn_id) WHERE decision IS NULL;

-- decision changes from NULL to a value once. Later changes of decision or decided_at are refused.
CREATE FUNCTION acp_bot_permission_decision_once()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.decision IS NOT NULL AND (NEW.decision IS DISTINCT FROM OLD.decision OR NEW.decided_at IS DISTINCT FROM OLD.decided_at) THEN
    RAISE EXCEPTION 'acp bot permission decision is already set';
  END IF;
  IF NEW.request_id IS DISTINCT FROM OLD.request_id OR NEW.turn_id IS DISTINCT FROM OLD.turn_id
    OR NEW.tool_call_id IS DISTINCT FROM OLD.tool_call_id OR NEW.options IS DISTINCT FROM OLD.options THEN
    RAISE EXCEPTION 'acp bot permission request content is fixed';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER acp_bot_permission_decision_once_trg
  BEFORE UPDATE ON acp_bot_permission_requests
  FOR EACH ROW EXECUTE FUNCTION acp_bot_permission_decision_once();
