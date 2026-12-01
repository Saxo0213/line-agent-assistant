-- Group add-friend flag: the LINE app hides the add-friend button of a group member when GroupExtra.addFriendDisabled is true.
-- This migration only adds one nullable column. NULL means LINE has not told us. It does not change any existing row.
ALTER TABLE conversations ADD COLUMN can_add_member_as_friend boolean;
