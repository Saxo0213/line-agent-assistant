/**
 * The relation of one `GetContactsV3Response` entry, mapped as the LINE Android APK does it
 * (`com/linecorp/line/mainchatdata/contact/w.java:238-256`, function `c(q2)`; `q2` is `mh7/q2.java`, the entry struct).
 *
 * APK steps (all on the union fields of the entry):
 * - `blockDetail` is present when its union is `user` or `bot` (`a1.j()`, `a1.h()`); `notBlocked` is absent (w.java:239).
 * - `friendDetail` is present when its union is `user` or `bot` (`d2.j()`, `d2.h()`); `notFriend` is absent (w.java:240).
 * - `deletedFromBlockList` is field 3 of `UserBlockDetail` (`mh7/x6.java:18`) and of `BotBlockDetail` (`mh7/e1.java:18`) (w.java:241).
 * - `recommendationDetail` is present when its union is `recommendationDetail` (`b4.h()`, field 1; `notRecommended` is field 2) (w.java:242).
 * Result order (w.java:243-255): blocked with deletedFromBlockList is DELETED_BLOCKED; blocked with a friend detail is BLOCKED;
 * other blocked is BLOCKED_RECOMMENDED; friend is FRIEND; recommended is RECOMMENDED; everything else is UNSPECIFIED.
 */
export type ContactRelation = 'DELETED_BLOCKED' | 'BLOCKED' | 'BLOCKED_RECOMMENDED' | 'FRIEND' | 'RECOMMENDED' | 'UNSPECIFIED';

type Union = Readonly<{ user?: unknown; bot?: unknown; recommendationDetail?: unknown }> | null | undefined;
type BlockUnion = Readonly<{ user?: { deletedFromBlockList?: unknown } | null; bot?: { deletedFromBlockList?: unknown } | null }> | null | undefined;

function isSet(value: unknown): boolean { return value !== undefined && value !== null; }

export function contactRelationOfEntry(entry: unknown): ContactRelation {
  const raw = (entry ?? {}) as { friendDetail?: Union; blockDetail?: BlockUnion; recommendationDetail?: Union };
  const friend = isSet(raw.friendDetail?.user) || isSet(raw.friendDetail?.bot);
  const block = raw.blockDetail;
  const blocked = isSet(block?.user) || isSet(block?.bot);
  const deleted = (isSet(block?.user) && block?.user?.deletedFromBlockList === true)
    || (isSet(block?.bot) && block?.bot?.deletedFromBlockList === true);
  const recommended = isSet(raw.recommendationDetail?.recommendationDetail);
  if (blocked) {
    if (deleted) return 'DELETED_BLOCKED';
    return friend ? 'BLOCKED' : 'BLOCKED_RECOMMENDED';
  }
  if (friend) return 'FRIEND';
  return recommended ? 'RECOMMENDED' : 'UNSPECIFIED';
}
