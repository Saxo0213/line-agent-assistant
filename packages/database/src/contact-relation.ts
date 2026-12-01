import { contactRelationOfContactStatus, type ContactRelation } from '@line-agent/contracts';

/**
 * `line_contacts.native_status` holds the LINE `ContactStatus` number. The status to relation mapping is the one copy in
 * `@line-agent/contracts` (`contactRelationOfContactStatus`). A number that is not in the list has no APK mapping: the result is null
 * and the caller reads the server.
 */

const STATUS_OF_RELATION: Readonly<Record<ContactRelation, number>> = {
  UNSPECIFIED: 0, FRIEND: 1, BLOCKED: 2, RECOMMENDED: 3, BLOCKED_RECOMMENDED: 4, DELETED_BLOCKED: 6,
};

export function contactRelationOfNativeStatus(status: number | null | undefined): ContactRelation | null {
  return typeof status === 'number' ? contactRelationOfContactStatus(status) : null;
}

export function nativeStatusOfContactRelation(relation: ContactRelation): number {
  return STATUS_OF_RELATION[relation];
}

/**
 * Whether the add-friend button shows on the member card of a group or room chat (APK `UserProfileTaskButtonViewModel.m7`,
 * lines 582-639, for a card opened from the member list with profile action 1 and source LINE_PROFILE `com/linecorp/line/profile/f.java:293`):
 * - RECOMMENDED and UNSPECIFIED show the button when the chat allows it (cases 4 and 5, `kVarArr4` is ADD when `cw6/p.java:671` is true).
 * - FRIEND, BLOCKED, BLOCKED_RECOMMENDED and DELETED_BLOCKED never show it (cases 1-3 and 6).
 * `canAddMemberAsFriend` is the group flag (`cw6/p.java:671`: `hVar != null ? hVar.canAddMemberAsFriend : true`). A chat with no group data
 * (a room, or a group whose flag is not stored: null) has no flag, and the APK treats that as true.
 */
export function memberCardAddable(relation: ContactRelation, canAddMemberAsFriend: boolean | null | undefined): boolean {
  if (relation !== 'RECOMMENDED' && relation !== 'UNSPECIFIED') return false;
  return canAddMemberAsFriend !== false;
}
