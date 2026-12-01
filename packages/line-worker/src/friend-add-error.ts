import { relationAddServerError, talkServerError, type RelationAddServerErrorCode, type TalkServerErrorCode } from '@line-agent/contracts';

const FRIEND_ADD_RESULT_ERRORS = [
  'UNKNOWN', 'INVALID_TARGET_USER', 'AGE_VALIDATION', 'TOO_MANY_FRIENDS', 'TOO_MANY_REQUESTS',
  'MALFORMED_REQUEST', 'TRACKING_META_QRCODE_FAVORED', 'TRACKING_META_UPGRADE_FAVORED',
  // APK `mh7/i4.java:5-16` (RejectionReason 0-11); linejs-types LN0_F0 names 0-6 only, so linejs gives 7-11 as numbers.
  'NOT_FOUND', 'FEATURE_RESTRICTED', 'SELF_CONTACT', 'NOT_PREMIUM',
] as const;
const FRIEND_ADD_REJECTION_NAMES = new Set<string>(FRIEND_ADD_RESULT_ERRORS);

export function friendAddResultCode(value: unknown): RelationAddServerErrorCode | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < FRIEND_ADD_RESULT_ERRORS.length) {
    return relationAddServerError(FRIEND_ADD_RESULT_ERRORS[value])?.code ?? null;
  }
  return null;
}

export function friendAddRejectionReason(value: unknown): RelationAddServerErrorCode | null {
  return friendAddResultCode(value) ?? (typeof value === 'string' && FRIEND_ADD_REJECTION_NAMES.has(value)
    ? relationAddServerError(value)?.code ?? null : null);
}

export type RelationAddFailure = Readonly<{
  status: 'failed' | 'unknown';
  error: RelationAddServerErrorCode | TalkServerErrorCode | 'TRANSPORT_OUTCOME_UNKNOWN';
}>;

function ownValue(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

/**
 * Decode the exception data that linejs attaches to a failed `/RE4` `addFriendByMid` call. The reply union has
 * `be` (RejectedException.rejectionReason), `ce` (ServerFailureException) and `te` (TalkException.code).
 * Returns null when the data holds none of them; the caller then keeps its unknown path.
 */
export function decodeRelationAddFailure(data: unknown): RelationAddFailure | null {
  const be = ownValue(data, 'be');
  if (be !== undefined && be !== null) {
    const code = friendAddRejectionReason(ownValue(be, 'rejectionReason'));
    return { status: 'failed', error: code ?? 'LINE_RELATION_ADD_UNKNOWN' };
  }
  const te = ownValue(data, 'te');
  if (te !== undefined && te !== null) {
    const projection = talkServerError(ownValue(te, 'code'));
    return projection ? { status: 'failed', error: projection.code } : { status: 'unknown', error: 'TRANSPORT_OUTCOME_UNKNOWN' };
  }
  const ce = ownValue(data, 'ce');
  if (ce !== undefined && ce !== null) return { status: 'unknown', error: 'TRANSPORT_OUTCOME_UNKNOWN' };
  return null;
}
