import type { ContactRelation } from './worker-v2.js';

/**
 * The relation of one LINE `ContactStatus` (APK `iu8/p7.java`: UNSPECIFIED 0, FRIEND 1, FRIEND_BLOCKED 2, RECOMMEND 3,
 * RECOMMEND_BLOCKED 4, DELETED 5, DELETED_BLOCKED 6). The APK relation names come from `contact/w.java:243-255`:
 * a blocked contact with a friend detail is BLOCKED, a blocked contact without one is BLOCKED_RECOMMENDED, a friend is FRIEND,
 * a recommended contact is RECOMMENDED, and everything else is UNSPECIFIED. DELETED maps to the UNSPECIFIED contact status (`oi3/j.java:48-49`).
 * This is the only copy of the mapping: the database package (`line_contacts.native_status`) and the line-worker (the `Contact.status`
 * of a `getContactsV2` entry) both use it.
 */
const RELATION_OF_STATUS: Readonly<Record<number, ContactRelation>> = {
  0: 'UNSPECIFIED', 1: 'FRIEND', 2: 'BLOCKED', 3: 'RECOMMENDED', 4: 'BLOCKED_RECOMMENDED', 5: 'UNSPECIFIED', 6: 'DELETED_BLOCKED',
};

/** The names of the linejs-types `ContactStatus` enum (thrift.mjs:197). linejs gives the name for a known number. */
const STATUS_OF_NAME: Readonly<Record<string, number>> = {
  UNSPECIFIED: 0, FRIEND: 1, FRIEND_BLOCKED: 2, RECOMMEND: 3, RECOMMEND_BLOCKED: 4, DELETED: 5, DELETED_BLOCKED: 6,
};

/**
 * The status is the number, or the enum name that linejs gives for a known number. A value that is not in the list has no APK
 * mapping: the result is null.
 */
export function contactRelationOfContactStatus(status: unknown): ContactRelation | null {
  if (typeof status === 'string') return contactRelationOfContactStatus(Object.hasOwn(STATUS_OF_NAME, status) ? STATUS_OF_NAME[status] : null);
  return typeof status === 'number' && Number.isInteger(status) ? RELATION_OF_STATUS[status] ?? null : null;
}
