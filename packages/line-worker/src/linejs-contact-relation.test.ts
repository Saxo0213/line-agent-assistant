import { describe, expect, it } from 'vitest';
import { contactRelationOfEntry } from './linejs-contact-relation.js';

const notFriend = { notFriend: {} };
const notBlocked = { notBlocked: {} };
const notRecommended = { notRecommended: {} };

describe('contactRelationOfEntry (APK contact/w.java:238-256)', () => {
  it.each([
    ['blocked with deletedFromBlockList (user)', { friendDetail: { user: {} }, blockDetail: { user: { deletedFromBlockList: true } }, recommendationDetail: notRecommended }, 'DELETED_BLOCKED'],
    ['blocked with deletedFromBlockList (bot)', { friendDetail: notFriend, blockDetail: { bot: { deletedFromBlockList: true } }, recommendationDetail: notRecommended }, 'DELETED_BLOCKED'],
    ['blocked with a friend detail', { friendDetail: { user: {} }, blockDetail: { user: { deletedFromBlockList: false } }, recommendationDetail: notRecommended }, 'BLOCKED'],
    ['blocked without a friend detail', { friendDetail: notFriend, blockDetail: { user: {} }, recommendationDetail: { recommendationDetail: {} } }, 'BLOCKED_RECOMMENDED'],
    ['friend', { friendDetail: { user: {} }, blockDetail: notBlocked, recommendationDetail: notRecommended }, 'FRIEND'],
    ['friend (bot)', { friendDetail: { bot: {} }, blockDetail: notBlocked }, 'FRIEND'],
    ['recommended', { friendDetail: notFriend, blockDetail: notBlocked, recommendationDetail: { recommendationDetail: {} } }, 'RECOMMENDED'],
    ['nothing set', { friendDetail: notFriend, blockDetail: notBlocked, recommendationDetail: notRecommended }, 'UNSPECIFIED'],
    ['no detail at all', {}, 'UNSPECIFIED'],
  ])('%s', (_name, entry, relation) => {
    expect(contactRelationOfEntry(entry)).toBe(relation);
  });
});
