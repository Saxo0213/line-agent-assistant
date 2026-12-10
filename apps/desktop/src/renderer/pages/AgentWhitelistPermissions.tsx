import { generatedMessageText, useSafeErrorText, useDesktopText } from '../desktop-i18n.js';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AGENT_PERMISSIONS } from '@line-agent/contracts';
import type { AgentPermissionsView, AgentPermissionId, AgentPermissionRule, IpcResult } from '@line-agent/contracts';
import type { DesktopApi } from '../../preload/api.js';

type Effect = 'ALLOW' | 'DENY';
type Choice = Effect | 'INHERIT';
export type PermissionMessage = { kind: 'notice' | 'error'; text: string };

// Catalog IDs are authorization data; labels and descriptions are desktop-owned copy.
const PERMISSION_COPY = {
  'records.query_current_chat': 'permissionCurrentChat',
  'records.query_all_chats': 'permissionAllChats',
  'chat_folder.read': 'permissionFolderRead',
  'chat_folder.write': 'permissionFolderWrite',
  'agent.local_tools': 'permissionLocalTools',
  'project_folder.read': 'permissionProjectFolderRead',
  'project_folder.write': 'permissionProjectFolderWrite',
} as const satisfies Record<AgentPermissionId, string>;

export function errorOf(result: IpcResult, safeErrorText: ReturnType<typeof useSafeErrorText>): { code: string; message: string } | null {
  return result.type === 'error' ? { code: result.code, message: safeErrorText(result) } : null;
}

function Segmented<V extends string>({ label, value, disabled, options, onSelect }: {
  label: string;
  value: V;
  disabled: boolean;
  options: Array<{ value: V; text: string; disabled?: boolean; title?: string; tone: 'deny' | 'inherit' | 'allow' }>;
  onSelect: (value: V) => void;
}) {
  return <div className="perm-segmented" role="radiogroup" aria-label={label}>
    {options.map((option) => <button key={option.value} type="button" role="radio" aria-checked={value === option.value}
      className={`perm-seg perm-seg-${option.tone}${value === option.value ? ' active' : ''}`} title={option.title}
      disabled={disabled || option.disabled} onClick={() => { if (value !== option.value) onSelect(option.value); }}>{option.text}</button>)}
  </div>;
}

/** A chat that fixes the scope of the whitelist permission rows. */
export type WhitelistFixedChat = { chatType: 'direct' | 'group' | 'room'; chatId: string };

/**
 * The whitelist permission rows (7 capabilities, each deny / system default / allow) with their load, save and version checks.
 * Settings renders it as a card with a group or direct scope selector. The chat settings dialog passes `fixedChat`
 * and renders it without the card, the scope selector and the group selector.
 * `notWhitelistedText` is shown for a fixed direct chat whose person is not on the whitelist.
 */
export function AgentWhitelistPermissions({ api, accountId, fixedChat, notWhitelistedText }: {
  api: DesktopApi;
  accountId: string;
  fixedChat?: WhitelistFixedChat;
  notWhitelistedText?: string;
}) {
  const desktopText = useDesktopText();
  const safeErrorText = useSafeErrorText();
  const EFFECT_LABEL: Record<Effect, string> = { ALLOW: desktopText('allow'), DENY: desktopText('deny') };
  const conflictMessage = () => desktopText('settingsChangedElsewhereAndHaveBeenReloaded77');
  const [view, setView] = useState<AgentPermissionsView | null>(null);
  const [globalDefaults, setGlobalDefaults] = useState<AgentPermissionsView['defaults']>([]);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<PermissionMessage | null>(null);
  const [subjectMid, setSubjectMid] = useState('');
  const [scopeMode, setScopeMode] = useState<'group' | 'direct'>('group');
  const [groupKey, setGroupKey] = useState('');
  const [groupMembers, setGroupMembers] = useState<{ key: string; mids: ReadonlySet<string> } | null>(null);
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());
  const [revoking, setRevoking] = useState(false);
  const requestSeq = useRef(0);
  const revokePendingRef = useRef(false);
  const defaultsSeq = useRef(0);
  const accountRef = useRef(accountId);
  accountRef.current = accountId;

  const load = useCallback(async (id: string): Promise<AgentPermissionsView | null> => {
    // A load for an account that is no longer selected must not touch state or cancel the current account's load.
    if (id !== accountRef.current) return null;
    const seq = ++requestSeq.current;
    setLoading(true);
    try {
      const next = await api.getAgentPermissions(id);
      if (seq !== requestSeq.current) return null;
      setView(next);
      setGlobalDefaults(next.defaults);
      const nextUsers = next.subjects.filter((s): s is Extract<typeof s, { kind: 'USER' }> => s.kind === 'USER');
      setSubjectMid((current) => current && nextUsers.some((user) => user.mid === current) ? current : nextUsers[0]?.mid ?? '');
      return next;
    } catch (error) {
      if (seq === requestSeq.current) setMessage({ kind: 'error', text: safeErrorText(error, desktopText('unableToReadPermissions')) });
      return null;
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [api, desktopText, safeErrorText]);

  const loadGlobalDefaults = useCallback(async (): Promise<boolean> => {
    const seq = ++defaultsSeq.current;
    try {
      const next = await api.getAgentPermissionDefaults();
      if (seq !== defaultsSeq.current) return false;
      setGlobalDefaults(next.rules);
      return true;
    } catch (error) {
      if (seq === defaultsSeq.current) setMessage({ kind: 'error', text: safeErrorText(error, desktopText('unableToLoadDefaultsForFutureAgentAccounts')) });
      return false;
    }
  }, [api, desktopText, safeErrorText]);

  useEffect(() => {
    if (!accountId) {
      setView(null);
      void loadGlobalDefaults();
      return () => { defaultsSeq.current += 1; };
    }
    setView(null); setSubjectMid(''); setMessage(null); setSaving(new Set());
    void load(accountId);
    return () => { requestSeq.current += 1; };
  }, [accountId, load, loadGlobalDefaults]);

  useEffect(() => {
    if (typeof api.onEvent !== 'function') return;
    return api.onEvent((event) => {
      // Capability rules changed from LINE /權限: re-read them for the selected Agent account.
      if (event.type === 'agentPermissionsChanged' && accountRef.current) void load(accountRef.current);
    });
  }, [api, load]);

  /** Returns true when the action succeeded for a still-selected account; stale-account results are dropped. */
  async function handleResult(id: string, result: IpcResult): Promise<boolean> {
    if (id !== accountRef.current) return false;
    const failure = errorOf(result, safeErrorText);
    if (!failure) return true;
    if (failure.code === 'PERMISSION_VERSION_CONFLICT') {
      if (await load(id)) setMessage({ kind: 'notice', text: conflictMessage() });
    } else {
      setMessage({ kind: 'error', text: safeErrorText(failure) });
    }
    return false;
  }

  function markSaving(key: string, on: boolean) {
    setSaving((current) => { const next = new Set(current); if (on) next.add(key); else next.delete(key); return next; });
  }

  async function savePermission(permission: string, effect: Choice, expectedVersion: number) {
    const useFutureDefault = !accountId && !selectedUser && eligibleUsers.length === 0;
    if (!useFutureDefault && (!selectedUser || !scope)) return;
    const key = `perm:${permission}`;
    const id = accountId;
    markSaving(key, true); setMessage(null);
    try {
      if (useFutureDefault) {
        const result = await api.setAgentPermissionDefault({ permission: permission as AgentPermissionRule['permission'], effect, expectedVersion });
        const failure = errorOf(result, safeErrorText);
        if (failure) {
          if (failure.code === 'PERMISSION_VERSION_CONFLICT') {
            if (await loadGlobalDefaults()) setMessage({ kind: 'notice', text: conflictMessage() });
          } else setMessage({ kind: 'error', text: safeErrorText(failure) });
        } else {
          if (await loadGlobalDefaults()) setMessage({ kind: 'notice', text: desktopText('defaultsForFutureAgentAccountsSaved') });
          if (id) await load(id);
        }
        return;
      }
      const subject = { kind: 'USER' as const, mid: activeMid };
      const result = await api.setAgentPermission({ accountId: id, subject, ...scope!,
        permission: permission as AgentPermissionRule['permission'], effect, expectedVersion });
      if (await handleResult(id, result)) await load(id);
    } catch (error) {
      if (id === accountRef.current) setMessage({ kind: 'error', text: safeErrorText(error, desktopText('unableToSave')) });
    } finally { markSaving(key, false); }
  }

  async function saveGroupAdmin(enabled: boolean, expectedVersion: number) {
    if (!selectedUser || !accountId || !scope || scope.chatType === 'direct') return;
    const key = 'group-admin';
    const id = accountId;
    markSaving(key, true); setMessage(null);
    try {
      await api.setAgentGroupAdmin({ accountId: id, mid: selectedUser.mid, chatType: scope.chatType, chatId: scope.chatId, enabled, expectedVersion });
      if (id === accountRef.current) await load(id);
    } catch (error) {
      if (id !== accountRef.current) return;
      if (error instanceof Error && error.name === 'PERMISSION_VERSION_CONFLICT') {
        if (await load(id)) setMessage({ kind: 'notice', text: conflictMessage() });
      } else setMessage({ kind: 'error', text: safeErrorText(error, desktopText('unableToSave')) });
    } finally { markSaving(key, false); }
  }

  async function revokeSelectedUser() {
    if (!selectedUser || !accountId || revokePendingRef.current) return;
    const targetMid = selectedUser.mid;
    const scopes = [
      ...(selectedUser.grantScope === 'ACCOUNT' ? [desktopText('allAccountsIncludingDirectChats')] : []),
      ...selectedUser.chatScopes.map((chat) => view?.eligibleChats.find((item) => item.chatType === chat.chatType && item.chatId === chat.chatId)?.title || chat.chatId),
    ];
    const scopeText = scopes.length ? scopes.join('、') : desktopText('currentSelection');
    if (!window.confirm(desktopText('revokeAllAgentAccessForArg0NNscopeArg1', { arg0: selectedUser.displayName || selectedUser.mid, arg1: scopeText }))) return;
    const id = accountId;
    revokePendingRef.current = true;
    setRevoking(true);
    setMessage(null);
    try {
      const result = await api.revokeAgentWhitelistUser(id, selectedUser.mid);
      const failure = errorOf(result, safeErrorText);
      if (failure) {
        setMessage({ kind: 'error', text: safeErrorText(failure) });
        return;
      }
      const refreshed = await load(id);
      if (!refreshed || id !== accountRef.current) return;
      if (refreshed.subjects.some((subject) => subject.kind === 'USER' && subject.mid === targetMid)) {
        setMessage({ kind: 'error', text: desktopText('someGrantsRemainActiveAccessHasNotBeenFully') });
      } else {
        setMessage({ kind: 'notice', text: desktopText('userAccessRevokedArg0', { arg0: scopeText }) });
      }
    } catch (error) {
      if (id === accountRef.current) setMessage({ kind: 'error', text: safeErrorText(error, desktopText('unableToRevokeAgentAccess')) });
    } finally { revokePendingRef.current = false; setRevoking(false); }
  }

  const messageSlot = <div className="perm-message-slot">{message && <div className={message.kind === 'error' ? 'error-banner' : 'inline-notice'} role={message.kind === 'error' ? 'alert' : 'status'}>{generatedMessageText(message.text)}</div>}</div>;

  const fixedDirect = fixedChat?.chatType === 'direct';
  const effectiveScopeMode = fixedChat ? (fixedDirect ? 'direct' : 'group') : scopeMode;
  // A fixed direct chat names its person; otherwise the selected account decides.
  const activeMid = fixedDirect ? fixedChat!.chatId : subjectMid;
  const users = view?.subjects.filter((s): s is Extract<typeof s, { kind: 'USER' }> => s.kind === 'USER') ?? [];
  const rules = view?.rules ?? [];
  const groupChats = (view?.eligibleChats ?? []).filter((chat): chat is typeof chat & { chatType: 'group' | 'room' } => chat.chatType === 'group' || chat.chatType === 'room');
  const selectedGroup: { chatType: WhitelistFixedChat['chatType']; chatId: string } | undefined = fixedChat && !fixedDirect
    ? { chatType: fixedChat.chatType, chatId: fixedChat.chatId }
    : groupChats.find((chat) => `${chat.chatType}:${chat.chatId}` === groupKey) ?? groupChats[0];
  const scope = effectiveScopeMode === 'direct' && activeMid
    ? { chatType: 'direct' as const, chatId: activeMid }
    : selectedGroup ? { chatType: selectedGroup.chatType, chatId: selectedGroup.chatId } : null;
  // Group scope starts from the members of the group. Until the member list is read, the list is empty (fail closed).
  const memberScopeKey = effectiveScopeMode === 'group' && accountId && selectedGroup ? `${accountId}\n${selectedGroup.chatType}\n${selectedGroup.chatId}` : '';
  useEffect(() => {
    setGroupMembers(null);
    if (!memberScopeKey || typeof api.listConversationMembers !== 'function') return;
    let stale = false;
    const [memberAccountId, chatType, chatId] = memberScopeKey.split('\n') as [string, 'group' | 'room', string];
    void api.listConversationMembers({ accountId: memberAccountId, chatType, chatId })
      .then((result) => { if (!stale) setGroupMembers({ key: memberScopeKey, mids: new Set(result.members.map((member) => member.mid)) }); })
      .catch(() => { /* The list stays empty. */ });
    return () => { stale = true; };
  }, [api, memberScopeKey]);
  const memberMids = groupMembers && groupMembers.key === memberScopeKey ? groupMembers.mids : null;
  const eligibleUsers = effectiveScopeMode === 'direct'
    ? users.filter((user) => user.grantScope === 'ACCOUNT')
    : users.filter((user) => !!memberMids?.has(user.mid)
      && (user.grantScope === 'ACCOUNT' || user.chatScopes.some((chat) => chat.chatType === selectedGroup?.chatType && chat.chatId === selectedGroup?.chatId)));
  const selectedUser = eligibleUsers.find((user) => user.mid === activeMid) ?? null;
  const catalog = view?.catalog ?? AGENT_PERMISSIONS;
  useEffect(() => {
    if (selectedGroup && !fixedChat && groupKey !== `${selectedGroup.chatType}:${selectedGroup.chatId}`) setGroupKey(`${selectedGroup.chatType}:${selectedGroup.chatId}`);
  }, [selectedGroup, groupKey, fixedChat]);
  useEffect(() => {
    // In group scope the list is not known until the member read ends; keep the selection until then.
    if (effectiveScopeMode === 'group' && !!accountId && !memberMids) return;
    if (subjectMid && !eligibleUsers.some((user) => user.mid === subjectMid)) setSubjectMid('');
  }, [eligibleUsers, subjectMid, effectiveScopeMode, accountId, memberMids]);
  const ruleOf = (permission: string, mid: string, chatType: string | null, chatId: string | null): AgentPermissionRule | undefined =>
    rules.find((rule) => rule.permission === permission && rule.subject.kind === 'USER' && rule.subject.mid === mid && rule.chatType === chatType && rule.chatId === chatId);
  const globalDefaultOf = (permission: string) => globalDefaults.find((item) => item.permission === permission);
  const fallbackEffect = (permission: string): Effect => {
    const userRule = rules.find((rule) => rule.permission === permission && rule.subject.kind === 'USER' && rule.subject.mid === activeMid && rule.chatType === null);
    const everyoneRule = rules.find((rule) => rule.permission === permission && rule.subject.kind === 'EVERYONE');
    return userRule?.effect ?? everyoneRule?.effect ?? globalDefaultOf(permission)?.effect ?? catalog.find((entry) => entry.id === permission)?.defaultEffect ?? 'DENY';
  };

  const accountSelect = <label className="perm-scope-field">{desktopText('account')}<select aria-label={desktopText('account')} value={selectedUser?.mid ?? ''} disabled={eligibleUsers.length === 0 || fixedDirect}
    onChange={(event) => setSubjectMid(event.target.value)}>
    <option value="" disabled>{desktopText('selectAnAllowlistedUser')}</option>
    {eligibleUsers.map((user) => <option key={user.mid} value={user.mid}>{user.displayName || user.mid}</option>)}
  </select></label>;

  // A fixed direct chat whose person is not on the whitelist has no rows to show.
  const notWhitelisted = !!fixedChat && fixedDirect && !!view && !loading && !selectedUser;

  const groupAdmin = selectedUser && scope ? view?.groupAdmins?.find((item) => item.mid === selectedUser.mid && item.chatType === scope.chatType && item.chatId === scope.chatId) : undefined;
  const groupAdminLabel = desktopText('groupAdminRole');
  const rows = <ul className="perm-list" aria-label={selectedUser ? desktopText('permissionsForArg0', { arg0: selectedUser.displayName }) : desktopText('allowlistPermissions126')}>
    {effectiveScopeMode === 'group' && !!accountId && <li className="perm-row" key="group-admin">
      <div className="perm-row-copy"><strong>{groupAdminLabel}</strong><small>{desktopText('groupAdminRoleHelp')}</small></div>
      <Segmented label={groupAdminLabel} value={groupAdmin ? 'ALLOW' : 'DENY'} disabled={!selectedUser || !scope || saving.has('group-admin')}
        onSelect={(next) => void saveGroupAdmin(next === 'ALLOW', groupAdmin?.version ?? 0)}
        options={[{ value: 'DENY', text: desktopText('deny129'), tone: 'deny' }, { value: 'ALLOW', text: desktopText('allow130'), tone: 'allow' }]} />
    </li>}
    {catalog.map((entry) => {
      const copyKey = PERMISSION_COPY[entry.id];
      const label = desktopText(copyKey);
      const description = desktopText(`${copyKey}Description`);
      const futureDefault = !accountId && !selectedUser && eligibleUsers.length === 0 ? globalDefaultOf(entry.id) : undefined;
      const rule = selectedUser && scope ? ruleOf(entry.id, selectedUser.mid, scope.chatType, scope.chatId) : undefined;
      const inherited = fallbackEffect(entry.id);
      const value: Choice = rule?.effect ?? futureDefault?.effect ?? 'INHERIT';
      const inheritText = selectedUser ? desktopText('inheritArg0', { arg0: EFFECT_LABEL[inherited] }) : desktopText('useSystemDefaultArg0', { arg0: EFFECT_LABEL[catalog.find((item) => item.id === entry.id)?.defaultEffect ?? 'DENY'] });
      return <li className="perm-row" key={entry.id}>
        <div className="perm-row-copy"><strong>{label}</strong><small>{description}</small></div>
        <Segmented label={label} value={value} disabled={(!selectedUser && (!!accountId || eligibleUsers.length > 0)) || (selectedUser && !scope) || saving.has(`perm:${entry.id}`)} onSelect={(next) => void savePermission(entry.id, next, rule?.version ?? futureDefault?.version ?? 0)}
          options={[{ value: 'DENY', text: desktopText('deny129'), tone: 'deny' }, { value: 'INHERIT', text: inheritText, tone: 'inherit' }, { value: 'ALLOW', text: desktopText('allow130'), tone: 'allow' }]} />
      </li>;
    })}
  </ul>;

  if (fixedChat) {
    return <div className="perm-whitelist-embedded" aria-busy={loading}>
      {messageSlot}
      {notWhitelisted
        ? <p className="muted">{notWhitelistedText}</p>
        : <>
          {!fixedDirect && <div className="perm-scope-selectors">{accountSelect}</div>}
          {rows}
        </>}
    </div>;
  }

  return <section className="panel perm-settings perm-whitelist-card" aria-labelledby="whitelist-settings-title" aria-busy={loading}>
    <div className="perm-whitelist-header">
      <h2 className="perm-card-title" id="whitelist-settings-title">{desktopText('allowlistPermissions')}</h2>
      <div className="perm-scope-mode" role="radiogroup" aria-label={desktopText('chatScope')}>
        <button type="button" role="radio" aria-checked={scopeMode === 'group'} className={`perm-subject${scopeMode === 'group' ? ' active' : ''}`} onClick={() => setScopeMode('group')}>{desktopText('group')}</button>
        <button type="button" role="radio" aria-checked={scopeMode === 'direct'} className={`perm-subject${scopeMode === 'direct' ? ' active' : ''}`} onClick={() => setScopeMode('direct')}>{desktopText('direct')}</button>
      </div>
    </div>
    {messageSlot}
    <div className="perm-scope-selectors">
      {scopeMode === 'group' && <label className="perm-scope-field">{desktopText('group')}<select aria-label={desktopText('group')} value={selectedGroup ? `${selectedGroup.chatType}:${selectedGroup.chatId}` : ''} disabled={groupChats.length === 0}
        onChange={(event) => { setGroupKey(event.target.value); setSubjectMid(''); }}>
        {groupChats.length === 0 && <option value="">{desktopText('noGroups')}</option>}
        {groupChats.map((chat) => <option key={`${chat.chatType}:${chat.chatId}`} value={`${chat.chatType}:${chat.chatId}`}>{chat.title || chat.chatId}</option>)}
      </select></label>}
      {accountSelect}
      <button type="button" className="perm-revoke-button" disabled={!selectedUser || loading || saving.size > 0 || revoking} onClick={() => void revokeSelectedUser()}>{desktopText('revoke')}</button>
    </div>
    {rows}
  </section>;
}
