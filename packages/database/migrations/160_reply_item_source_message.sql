-- The message that a reply point came from (segment mode). Schema only.
--
-- New column conversation_reply_items.source_message_id: the message_id of the Turn message that a supplement added as a point.
--   It is NULL for a point that the Agent listed with reply_plan.
--   It has no foreign key: conversation_messages has the key (session_id, message_id), and this table has no session_id.
-- No audit trigger list covers this table. No data changes.

ALTER TABLE conversation_reply_items ADD COLUMN source_message_id text;
