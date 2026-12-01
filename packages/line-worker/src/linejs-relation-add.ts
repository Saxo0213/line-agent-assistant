// Add friend by a verifiable basis, on the linejs Client engine (default off).
// The basis type has three kinds. A cold add (friend recommendation, search id, phone) does not exist in this type.
// Wire shape: `加好友協定規格_FriendTrackingRoute.md`, Part 0.5 (trackingMetaV2 union) and Part 1 (route table).

export type AddFriendBasis =
  | { kind: 'sharedChat'; chatMid: string }
  | { kind: 'qrTicket'; ticket: string }
  | { kind: 'reciprocal' };

const REFERENCE = {
  sharedChat: '{"screen":"talkroom:message","spec":"native"}',
  qrTicket: '{"screen":"qrcode","spec":"native"}',
  reciprocal: '{"screen":"usersWhoAddedYou","spec":"native"}',
} as const;

/** `{ reqSeq, userMid, tracking: { reference, trackingMetaV2 } }`. V1 `trackingMeta` stays unset. */
export function buildAddFriendV2Args(reqSeq: number, userMid: string, basis: AddFriendBasis): Record<string, unknown> {
  const trackingMetaV2 = basis.kind === 'sharedChat' ? { chat: { chatMid: basis.chatMid } }
    : basis.kind === 'qrTicket' ? { userTicket: { ticket: basis.ticket } }
      : { usersWhoAddedYou: {} };
  return { reqSeq, userMid, tracking: { reference: REFERENCE[basis.kind], trackingMetaV2 } };
}
