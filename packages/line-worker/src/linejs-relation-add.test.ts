import { describe, expect, it } from 'vitest';
import { buildAddFriendV2Args } from './linejs-relation-add.js';

const MID = `u${'b'.repeat(32)}`;

describe('buildAddFriendV2Args', () => {
  it('builds the sharedChat form', () => {
    expect(buildAddFriendV2Args(5, MID, { kind: 'sharedChat', chatMid: 'cX' })).toEqual({ reqSeq: 5, userMid: MID,
      tracking: { reference: '{"screen":"talkroom:message","spec":"native"}', trackingMetaV2: { chat: { chatMid: 'cX' } } } });
  });
  it('builds the qrTicket form', () => {
    expect(buildAddFriendV2Args(6, MID, { kind: 'qrTicket', ticket: 'tk' })).toEqual({ reqSeq: 6, userMid: MID,
      tracking: { reference: '{"screen":"qrcode","spec":"native"}', trackingMetaV2: { userTicket: { ticket: 'tk' } } } });
  });
  it('builds the reciprocal form', () => {
    expect(buildAddFriendV2Args(7, MID, { kind: 'reciprocal' })).toEqual({ reqSeq: 7, userMid: MID,
      tracking: { reference: '{"screen":"usersWhoAddedYou","spec":"native"}', trackingMetaV2: { usersWhoAddedYou: {} } } });
  });
});
