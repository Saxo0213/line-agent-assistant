-- External session waits for a contact reply (docs/design/external-session-contact-reply.md).
-- A watch is one direct chat of the Agent account that waits for a contact reply for one session. It lasts 24 hours after the last send.
CREATE TABLE external_session_watches (
  session_key text NOT NULL REFERENCES external_sessions(session_key) ON DELETE CASCADE,
  account_id text NOT NULL,
  chat_id text NOT NULL CHECK (chat_id <> ''),
  last_sent_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  closed_at timestamptz,
  PRIMARY KEY (session_key, account_id, chat_id)
);
CREATE INDEX external_session_watches_chat_idx ON external_session_watches (account_id, chat_id, last_sent_at DESC) WHERE closed_at IS NULL;

-- A reply of a contact has the source 'contact' and names the chat and the sender.
ALTER TABLE external_session_replies DROP CONSTRAINT external_session_replies_source_check;
ALTER TABLE external_session_replies ADD CONSTRAINT external_session_replies_source_check CHECK (source IN ('quote', 'agent', 'contact'));
ALTER TABLE external_session_replies ADD COLUMN chat_id text;
ALTER TABLE external_session_replies ADD COLUMN sender_id text;
ALTER TABLE external_session_replies ADD CONSTRAINT external_session_replies_contact_check
  CHECK (source <> 'contact' OR (chat_id IS NOT NULL AND sender_id IS NOT NULL));

-- A reply row stays append-only. The only allowed change is delivered_at from NULL to a time.
CREATE OR REPLACE FUNCTION guard_external_session_replies() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE'
    AND OLD.delivered_at IS NULL AND NEW.delivered_at IS NOT NULL
    AND NEW.reply_id = OLD.reply_id AND NEW.session_key = OLD.session_key AND NEW.source = OLD.source
    AND NEW.inbound_message_id = OLD.inbound_message_id AND NEW.text = OLD.text
    AND NEW.attachment_ids = OLD.attachment_ids AND NEW.note IS NOT DISTINCT FROM OLD.note
    AND NEW.chat_id IS NOT DISTINCT FROM OLD.chat_id AND NEW.sender_id IS NOT DISTINCT FROM OLD.sender_id
    AND NEW.created_at = OLD.created_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'external_session_replies is append-only; only delivered_at can change from NULL to a time';
END;
$$;
