-- The todo capture gets a third source: a message that has one keyword of the user list. Only the source check changes. No data change.
ALTER TABLE todos DROP CONSTRAINT todos_source_check;
ALTER TABLE todos ADD CONSTRAINT todos_source_check CHECK (source IN ('mention', 'reply', 'keyword', 'rule', 'agent', 'admin'));
