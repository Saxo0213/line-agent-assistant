import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { CommunityMemberDto } from '@line-agent/contracts';
import type { DesktopApi } from '../../preload/api.js';
import { useDesktopText, useSafeErrorText } from '../desktop-i18n.js';

type Notice = { kind: 'error'; text: string } | null;

/**
 * The member grants of one community chat (docs/architecture/agent-community-receive.md, C3). It lists the stored members by nickname.
 * A member with the Agent checkbox on has an ACTIVE grant (level AGENT_USE). One member can be marked as the primary admin; Main
 * revokes the grant of the earlier primary admin, so the list reloads after each change. The grants are set here only.
 */
export function CommunityMembers({ api, accountId, chatId }: { api: DesktopApi; accountId: string; chatId: string }) {
  const text = useDesktopText();
  const safeErrorText = useSafeErrorText();
  const [members, setMembers] = useState<readonly CommunityMemberDto[] | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [busyMid, setBusyMid] = useState<string | null>(null);
  const generation = useRef(0);

  // `keepNotice`: the reload after a save must not clear the error of that save.
  const load = useCallback(async (keepNotice = false) => {
    const mine = ++generation.current;
    if (typeof api.listCommunityMembers !== 'function') { setMembers([]); return; }
    try {
      const result = await api.listCommunityMembers(accountId, chatId);
      if (mine !== generation.current) return;
      if (result.type !== 'listCommunityMembers') { setNotice({ kind: 'error', text: safeErrorText(result, text('communityMembersLoadFailed')) }); setMembers([]); return; }
      if (!keepNotice) setNotice(null);
      setMembers(result.members);
    } catch (error) {
      if (mine !== generation.current) return;
      if (!keepNotice) setNotice({ kind: 'error', text: safeErrorText(error, text('communityMembersLoadFailed')) });
      setMembers((current) => current ?? []);
    }
  }, [api, accountId, chatId, safeErrorText, text]);

  useEffect(() => {
    setMembers(null); setNotice(null); setBusyMid(null);
    void load();
    return () => { ++generation.current; };
  }, [load]);

  async function change(member: CommunityMemberDto, role: 'MEMBER' | 'PRIMARY_ADMIN', status: 'ACTIVE' | 'REVOKED') {
    if (busyMid !== null || typeof api.setCommunityMemberGrant !== 'function') return;
    setBusyMid(member.memberMid); setNotice(null);
    try {
      const result = await api.setCommunityMemberGrant({ accountId, chatId, memberMid: member.memberMid, role, level: 'AGENT_USE', status });
      if (result.type !== 'setCommunityMemberGrant') setNotice({ kind: 'error', text: safeErrorText(result, text('communityMembersSaveFailed')) });
    } catch (error) {
      setNotice({ kind: 'error', text: safeErrorText(error, text('communityMembersSaveFailed')) });
    } finally {
      setBusyMid(null);
      // Main may have revoked the earlier primary admin, so the list is read again in every case.
      await load(true);
    }
  }

  return <div className="community-members" aria-busy={members === null}>
    <p className="muted">{text('communityMembersMeaning')}</p>
    <p className="muted">{text('communityMembersPrimaryAdminHelp')}</p>
    <div><button type="button" onClick={() => void load()} disabled={busyMid !== null}>{text('communityMembersRefresh')}</button></div>
    {notice && <div className="error-banner" role="alert">{notice.text}</div>}
    {members === null
      ? <p className="muted" role="status">{text('communityMembersLoading')}</p>
      : members.length === 0
        ? !notice && <p className="muted">{text('communityMembersEmpty')}</p>
        : <ul className="perm-list" aria-label={text('communityMembersListLabel')}>
          {members.map((member) => {
            const active = member.grant?.status === 'ACTIVE';
            const isPrimary = active && member.grant?.role === 'PRIMARY_ADMIN';
            const name = member.nickname?.trim() || text('communityMembersNoNickname');
            const busy = busyMid !== null;
            return <li className="perm-row" key={member.memberMid}>
              <div className="perm-row-copy"><strong>{name}</strong></div>
              <label className="schedule-enabled"><input type="checkbox" checked={active} disabled={busy}
                aria-label={`${name} ${text('communityMembersAgentUse')}`}
                onChange={(event) => void change(member, 'MEMBER', event.target.checked ? 'ACTIVE' : 'REVOKED')} />{text('communityMembersAgentUse')}</label>
              <label className="schedule-enabled"><input type="checkbox" checked={isPrimary} disabled={busy}
                aria-label={`${name} ${text('communityMembersPrimaryAdmin')}`}
                onChange={(event) => void change(member, event.target.checked ? 'PRIMARY_ADMIN' : 'MEMBER', 'ACTIVE')} />{text('communityMembersPrimaryAdmin')}</label>
            </li>;
          })}
        </ul>}
  </div>;
}
