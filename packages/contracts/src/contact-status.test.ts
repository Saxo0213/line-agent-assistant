import { expect, it } from 'vitest';
import { contactRelationOfContactStatus } from './contact-status.js';

it('maps a ContactStatus number or its linejs name to the APK relation', () => {
  const names = ['UNSPECIFIED', 'FRIEND', 'FRIEND_BLOCKED', 'RECOMMEND', 'RECOMMEND_BLOCKED', 'DELETED', 'DELETED_BLOCKED'];
  const relations = ['UNSPECIFIED', 'FRIEND', 'BLOCKED', 'RECOMMENDED', 'BLOCKED_RECOMMENDED', 'UNSPECIFIED', 'DELETED_BLOCKED'];
  names.forEach((name, number) => {
    expect(contactRelationOfContactStatus(number)).toBe(relations[number]);
    expect(contactRelationOfContactStatus(name)).toBe(relations[number]);
  });
  for (const value of [null, undefined, 7, -1, 1.5, 'NOPE', 'toString', {}]) expect(contactRelationOfContactStatus(value)).toBeNull();
});
