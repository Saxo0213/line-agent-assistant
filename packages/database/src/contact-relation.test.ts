import { describe, expect, it } from 'vitest';
import { CONTACT_RELATIONS } from '@line-agent/contracts';
import { contactRelationOfNativeStatus, memberCardAddable, nativeStatusOfContactRelation } from './contact-relation.js';

describe('contact relation of a native status', () => {
  it('maps the ContactStatus numbers to the APK relation names and returns null for NULL or an unknown number', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((status) => contactRelationOfNativeStatus(status)))
      .toEqual(['UNSPECIFIED', 'FRIEND', 'BLOCKED', 'RECOMMENDED', 'BLOCKED_RECOMMENDED', 'UNSPECIFIED', 'DELETED_BLOCKED']);
    for (const status of [null, undefined, 7, -1, 1.5]) expect(contactRelationOfNativeStatus(status)).toBeNull();
  });

  it('stores every relation as a number that maps back to the same relation', () => {
    for (const relation of CONTACT_RELATIONS) expect(contactRelationOfNativeStatus(nativeStatusOfContactRelation(relation))).toBe(relation);
  });
});

describe('member card add-friend button', () => {
  it('shows only for RECOMMENDED and UNSPECIFIED, and only when the chat does not forbid it', () => {
    const shown = (flag: boolean | null) => CONTACT_RELATIONS.filter((relation) => memberCardAddable(relation, flag));
    expect(shown(true)).toEqual(['RECOMMENDED', 'UNSPECIFIED']);
    expect(shown(null)).toEqual(['RECOMMENDED', 'UNSPECIFIED']);
    expect(shown(false)).toEqual([]);
  });
});
