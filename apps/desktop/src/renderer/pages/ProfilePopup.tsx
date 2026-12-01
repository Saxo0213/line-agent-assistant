import React, { useEffect, useRef, useState } from 'react';
import type { ConversationKey } from '@line-agent/contracts';
import type { DesktopApi } from '../../preload/api.js';
import { LineMediaImage } from '../LineMediaImage.js';
import { safeErrorTextFor, useDesktopLocale, useDesktopText } from '../desktop-i18n.js';
import { lineServerErrorText } from '../line-server-error-copy.js';

/** A target that the popup can show. `name` is the display name; the MID is never shown. */
export interface ProfilePopupTarget {
  mid: string;
  name: string;
  avatarEnabled: boolean;
  avatarTarget: React.ComponentProps<typeof LineMediaImage>['target'];
}

/** The attribute that marks an element which opens the popup. A press on it does not count as an outside click. */
export const PROFILE_ENTRY_ATTRIBUTE = 'data-profile-entry';

/** `hidden`: the member card of a group or room chat shows no add button (APK `UserProfileTaskButtonViewModel.m7`). */
type FriendState = 'loading' | 'failed' | 'friend' | 'not-friend' | 'hidden';

/**
 * A small card with the profile of one chat member. A direct chat checks the friend list once on open.
 * A group or room chat reads the member card from main and shows +好友 only when `addable` is true.
 * Only an Agent account renders it. +好友 needs the setting to be on.
 */
export function ProfilePopup({ api, route, target, basisEnabled, onClose }: {
  api: DesktopApi; route: ConversationKey; target: ProfilePopupTarget; basisEnabled: boolean; onClose: () => void;
}) {
  const locale = useDesktopLocale();
  const desktopText = useDesktopText();
  const root = useRef<HTMLDivElement>(null);
  const memberCard = route.chatType !== 'direct';
  const [friendState, setFriendState] = useState<FriendState>('loading');
  const [checkCount, setCheckCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; kind: 'ok' | 'error' } | null>(null);

  useEffect(() => {
    let current = true;
    setFriendState('loading');
    if (memberCard) {
      // A group or room member: main reads the member card and decides whether the +好友 button shows.
      if (!api.readChatMemberCard) { setFriendState('failed'); return undefined; }
      api.readChatMemberCard(route, target.mid).then(
        (result) => {
          if (!current) return;
          const card = result as { ok: boolean; addable?: boolean };
          setFriendState(card.ok ? (card.addable === true ? 'not-friend' : 'hidden') : 'failed');
        },
        () => { if (current) setFriendState('failed'); },
      );
      return () => { current = false; };
    }
    api.listFriends(route.accountId).then(
      (friends) => { if (current) setFriendState(friends.some((friend) => friend.mid === target.mid) ? 'friend' : 'not-friend'); },
      () => { if (current) setFriendState('failed'); },
    );
    return () => { current = false; };
  }, [api, route.accountId, route.chatType, route.chatId, memberCard, target.mid, checkCount]);

  useEffect(() => {
    const outside = (event: MouseEvent) => {
      const node = event.target as Element | null;
      if (root.current?.contains(node as Node)) return;
      if (node?.closest?.(`[${PROFILE_ENTRY_ATTRIBUTE}]`)) return;
      onClose();
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('mousedown', outside); document.removeEventListener('keydown', escape); };
  }, [onClose]);

  function failureText(code: string | undefined, status?: string): string {
    if (code === 'BASIS_NOT_VERIFIED') return desktopText('profileBasisNotVerified');
    if (code === 'ADD_FRIEND_DISABLED') return desktopText('profileSettingOff');
    if (code === 'SIDE_EFFECT_DENIED') return desktopText('profileSideEffectDenied');
    if (code === 'TRANSPORT_OUTCOME_UNKNOWN' || (code === undefined && status === 'unknown')) return desktopText('profileOutcomeUnknown');
    const server = lineServerErrorText(locale, code);
    if (server) return server;
    const known = safeErrorTextFor(locale, { code }, '');
    if (known) return known;
    return code ? `${desktopText('friendAddFailed')} (${code})` : desktopText('friendAddFailed');
  }

  async function addFriend() {
    if (busy || !api.addFriendFromChat) return;
    if (!window.confirm(desktopText('profileAddFriendConfirmArg0', { arg0: target.name }))) return;
    setBusy(true); setMessage(null);
    try {
      const result = await api.addFriendFromChat(route, target.mid) as
        { ok: boolean; status?: string; error?: string | null; code?: string; relation?: string };
      if (result.ok && result.status === 'added') {
        setMessage({ text: desktopText('profileAdded'), kind: 'ok' });
        // A member card hides the button after every add. Main reads and stores the relation after the add (APK contact/c.java:1764); the popup does not read the card again.
        if (memberCard) setFriendState('hidden');
        else setCheckCount((count) => count + 1);
      } else if (result.ok) {
        setMessage({ text: failureText(result.error ?? undefined, result.status), kind: 'error' });
      } else {
        setMessage({ text: failureText(result.code), kind: 'error' });
      }
    } catch {
      setMessage({ text: desktopText('friendAddFailed'), kind: 'error' });
    } finally { setBusy(false); }
  }

  return <div className="profile-popup" role="dialog" aria-modal="false" aria-label={target.name} ref={root}>
    <button type="button" className="profile-popup-close" aria-label={desktopText('profileClose')} title={desktopText('profileClose')} onClick={onClose}>×</button>
    <LineMediaImage api={api} enabled={target.avatarEnabled} target={target.avatarTarget} fallbackKind="person" className="profile-popup-avatar" />
    <strong className="profile-popup-name">{target.name}</strong>
    {friendState === 'loading' && <p className="muted" role="status">{desktopText('profileLoadingFriendState')}</p>}
    {friendState === 'failed' && <p className="profile-popup-note" role="alert">{desktopText('friendRelationCheckFailed')}</p>}
    {friendState === 'friend' && <p className="profile-popup-note" role="status">{desktopText('profileAlreadyFriend')}</p>}
    {friendState === 'not-friend' && (basisEnabled
      ? <button type="button" className="primary profile-popup-add" disabled={busy} onClick={() => void addFriend()}>{busy ? desktopText('profileAdding') : desktopText('profileAddFriend')}</button>
      : <p className="muted" role="status">{desktopText('profileSettingOff')}</p>)}
    {message && <p className={message.kind === 'error' ? 'profile-popup-note schedule-error' : 'profile-popup-note'} role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}</p>}
  </div>;
}
