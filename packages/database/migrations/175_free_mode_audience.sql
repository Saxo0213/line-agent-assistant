-- Group free mode audience (docs/architecture/group-free-mode.md).
-- audience: which senders feed the free-mode batch of the chat. 'whitelist' = Primary Admin, group admin and whitelisted members
-- (a community: members with an ACTIVE grant). 'all' = every member. Existing rows get 'whitelist'.

ALTER TABLE room_free_mode ADD COLUMN audience text NOT NULL DEFAULT 'whitelist' CHECK (audience IN ('whitelist', 'all'));
