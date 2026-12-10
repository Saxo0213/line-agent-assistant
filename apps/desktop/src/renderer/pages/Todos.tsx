import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AppSnapshot, Todo, TodoListFilter, TodoPage, TodoSettableStatus, TodoSource, TodoStatus } from '@line-agent/contracts';
import { TODO_TEXT_MAX } from '@line-agent/contracts';
import type { DesktopApi } from '../../preload/api.js';
import { useDesktopLocale, useDesktopText, useSafeErrorText } from '../desktop-i18n.js';
import { TodoJudgeSettingsPanel } from './TodoJudgeSettingsPanel.js';

type Range = '24h' | '72h' | '7d' | 'custom';
type Tab = 'open' | 'history';
/** The type filter of the 歷史 tab. */
type HistoryType = 'all' | 'done' | 'dismissed' | 'archived' | 'skipped';
const HISTORY_TYPES: readonly HistoryType[] = ['all', 'done', 'dismissed', 'archived', 'skipped'];
const RANGE_HOURS: Record<Exclude<Range, 'custom'>, number> = { '24h': 24, '72h': 72, '7d': 168 };
const chatKey = (chatType: string, chatId: string): string => JSON.stringify([chatType, chatId]);

/** The groups, rooms and communities that a todo can be added to: one entry for each chat, the Agent account first. */
export function todoChatOptions(accounts: readonly AppSnapshot['accounts'][number][], conversations: readonly AppSnapshot['conversations'][number][]):
  Array<{ key: string; accountId: string; chatType: 'group' | 'room' | 'community'; chatId: string; title: string }> {
  const rank = (accountId: string) => (accounts.find((account) => account.accountId === accountId)?.productRole === 'AGENT' ? 0 : 1);
  const chosen = new Map<string, { accountId: string; chatType: 'group' | 'room' | 'community'; chatId: string; title: string }>();
  for (const conversation of [...conversations].sort((left, right) => rank(left.accountId) - rank(right.accountId))) {
    if (conversation.localOnly || (conversation.chatType !== 'group' && conversation.chatType !== 'room' && conversation.chatType !== 'community')) continue;
    const key = chatKey(conversation.chatType, conversation.chatId);
    if (!chosen.has(key)) chosen.set(key, { accountId: conversation.accountId, chatType: conversation.chatType, chatId: conversation.chatId, title: conversation.title ?? '' });
  }
  return [...chosen].map(([key, value]) => ({ key, ...value })).sort((left, right) => left.title.localeCompare(right.title));
}

/** "Open chat" of a merged todo jumps to its newest message: the todo with the id of that message. A todo without merged messages stays as it is. */
function newestMessageTodo(todo: Todo): Todo {
  const newest = [...(todo.merged ?? [])].reverse().find((message) => message.sourceMessageId !== null);
  return newest ? { ...todo, sourceMessageId: newest.sourceMessageId } : todo;
}

/**
 * The 待辦 page (docs/design/group-todos.md): the todos of the groups and rooms, with filters, the status actions, a jump to the chat
 * and a form for a manual todo. `revision` changes when a new message arrives, so the list reloads.
 */
export function Todos({ api, accounts, conversations, headingRef, revision, onCountChange, onOpenChat }: {
  api: DesktopApi;
  accounts: readonly AppSnapshot['accounts'][number][];
  conversations: readonly AppSnapshot['conversations'][number][];
  headingRef: React.RefObject<HTMLHeadingElement | null>;
  revision: number;
  onCountChange: (count: number) => void;
  onOpenChat: (todo: Todo) => void;
}) {
  const text = useDesktopText();
  const locale = useDesktopLocale();
  const safeErrorText = useSafeErrorText();
  const [range, setRange] = useState<Range>('7d');
  const [customSince, setCustomSince] = useState('');
  const [tab, setTab] = useState<Tab>('open');
  const [historyType, setHistoryType] = useState<HistoryType>('all');
  const [chat, setChat] = useState('');
  const [sender, setSender] = useState('');
  const [page, setPage] = useState<TodoPage | null>(null);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [addChat, setAddChat] = useState('');
  const [addText, setAddText] = useState('');
  const [adding, setAdding] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const selectAllRef = useRef<HTMLInputElement>(null);
  const generation = useRef(0);

  const filter = useMemo((): TodoListFilter => {
    const since = range === 'custom'
      ? (customSince && !Number.isNaN(Date.parse(customSince)) ? new Date(customSince).toISOString() : undefined)
      : new Date(Date.now() - RANGE_HOURS[range] * 3_600_000).toISOString();
    const [chatType, chatId] = chat ? JSON.parse(chat) as ['group' | 'room' | 'community', string] : [];
    const status: NonNullable<TodoListFilter['status']> = tab === 'open' ? 'open' : historyType === 'all' ? 'history' : historyType;
    return { status, ...(since ? { since } : {}), ...(chatType && chatId ? { chat: { chatType, chatId } } : {}), ...(chat && sender ? { sender } : {}) };
    // `revision` makes the time window move on when a new message arrives.
  }, [range, customSince, tab, historyType, chat, sender, revision]);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    try {
      const next = await api.listTodos(filter);
      if (mine !== generation.current) return;
      setPage(next);
      setError('');
      onCountChange(next.openCount);
    } catch (failure) {
      if (mine === generation.current) setError(safeErrorText(failure, text('todoLoadFailed')));
    }
  }, [api, filter, onCountChange, safeErrorText, text]);
  useEffect(() => { void load(); }, [load]);

  async function change(todo: Todo, next: TodoSettableStatus) {
    if (busyId) return;
    setBusyId(todo.todoId);
    try { await api.updateTodo(todo.todoId, next); await load(); }
    catch (failure) { setError(safeErrorText(failure, text('todoActionFailed'))); }
    finally { setBusyId(null); }
  }

  async function togglePin(todo: Todo) {
    if (busyId) return;
    setBusyId(todo.todoId);
    try { await api.setTodoPinned(todo.todoId, todo.pinnedAt === null); await load(); }
    catch (failure) { setError(safeErrorText(failure, text('todoActionFailed'))); }
    finally { setBusyId(null); }
  }

  const selectable = useMemo(() => tab === 'open' ? (page?.todos ?? []).filter((todo) => todo.status === 'open') : [], [page, tab]);
  const selectedCount = selectable.filter((todo) => selected.has(todo.todoId)).length;
  /** A pinned todo cannot be dismissed or archived, so these bulk actions skip it. */
  const selectedUnpinnedCount = selectable.filter((todo) => selected.has(todo.todoId) && todo.pinnedAt === null).length;
  const allSelected = selectable.length > 0 && selectedCount === selectable.length;
  const actionBusy = busyId !== null;
  useEffect(() => { setSelected(new Set()); }, [range, customSince, tab, historyType, chat, sender]);
  useEffect(() => {
    const ids = new Set(selectable.map((todo) => todo.todoId));
    setSelected((current) => {
      const kept = [...current].filter((id) => ids.has(id));
      return kept.length === current.size ? current : new Set(kept);
    });
  }, [selectable]);
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = selectedCount > 0 && !allSelected;
  }, [selectedCount, allSelected]);

  function toggleOne(todoId: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(todoId); else next.delete(todoId);
      return next;
    });
  }

  async function changeSelected(next: TodoSettableStatus) {
    if (busyId) return;
    const targets = selectable.filter((todo) => selected.has(todo.todoId) && (next === 'done' || todo.pinnedAt === null));
    if (targets.length === 0) return;
    setBusyId('batch');
    let failed = 0;
    for (const todo of targets) {
      try { await api.updateTodo(todo.todoId, next); }
      catch { failed += 1; }
    }
    setSelected(new Set());
    await load();
    if (failed > 0) setError(text('todoBatchFailed', { arg0: failed }));
    setBusyId(null);
  }

  const options = useMemo(() => todoChatOptions(accounts, conversations), [accounts, conversations]);
  async function add(event: React.FormEvent) {
    event.preventDefault();
    const target = options.find((option) => option.key === addChat);
    const body = addText.trim();
    if (!target || !body || adding) return;
    setAdding(true);
    try {
      await api.addTodo({ chat: { accountId: target.accountId, chatType: target.chatType, chatId: target.chatId }, text: body });
      setAddText('');
      await load();
    } catch (failure) { setError(safeErrorText(failure, text('todoAddFailed'))); }
    finally { setAdding(false); }
  }

  const sourceLabel = (source: TodoSource) => ({ mention: text('todoSourceMention'), reply: text('todoSourceReply'), keyword: text('todoSourceKeyword'), rule: text('todoSourceRule'), agent: text('todoSourceAgent'), admin: text('todoSourceAdmin') })[source];
  const statusLabel = (value: TodoStatus | 'all') => ({ pending: text('todoStatusOpen'), merged: text('todoStatusOpen'), open: text('todoStatusOpen'), skipped: text('todoStatusSkipped'),
    done: text('todoStatusDone'), dismissed: text('todoStatusDismissed'), archived: text('todoStatusArchived'), all: text('todoStatusAll') })[value];
  const tabs: ReadonlyArray<{ id: Tab; label: string }> = [{ id: 'open', label: text('todoStatusOpen') }, { id: 'history', label: text('todoTabHistory') }];
  const tabKeyDown = (event: React.KeyboardEvent) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next = tab === 'open' ? 'history' : 'open';
    setTab(next);
    document.getElementById(`todo-tab-${next}`)?.focus();
  };
  const formatTime = (iso: string) => new Date(iso).toLocaleString(locale);
  const senderOf = (name: string | null, id: string | null) => name || id || text('todoUnknownSender');
  const toggleExpanded = (todoId: string) => setExpanded((current) => {
    const next = new Set(current);
    if (!next.delete(todoId)) next.add(todoId);
    return next;
  });

  return <div className="page todos-page">
    <header className="page-header compact"><div><div className="page-title-row"><h1 tabIndex={-1} ref={headingRef}>{text('todosPageTitle')}</h1>
      {page && <p>{text('todoOpenCount', { arg0: page.openCount })}</p>}</div></div><TodoJudgeSettingsPanel api={api} /></header>
    {error && <p role="alert" className="error-banner">{error}</p>}
    <div className="todo-tabs" role="tablist" aria-label={text('todoTabsLabel')} onKeyDown={tabKeyDown}>
      {tabs.map((item) => <button key={item.id} id={`todo-tab-${item.id}`} type="button" role="tab" aria-selected={tab === item.id} tabIndex={tab === item.id ? 0 : -1}
        onClick={() => setTab(item.id)}>{item.label}</button>)}
    </div>
    <div className="todo-filters">
      <label className="field">{text('todoFilterRange')}<select value={range} onChange={(event) => setRange(event.target.value as Range)}>
        <option value="24h">{text('todoRange24h')}</option><option value="72h">{text('todoRange72h')}</option>
        <option value="7d">{text('todoRange7d')}</option><option value="custom">{text('todoRangeCustom')}</option></select></label>
      {range === 'custom' && <label className="field">{text('todoRangeSince')}<input type="datetime-local" value={customSince} onChange={(event) => setCustomSince(event.target.value)} /></label>}
      {tab === 'history' && <label className="field">{text('todoFilterType')}<select value={historyType} onChange={(event) => setHistoryType(event.target.value as HistoryType)}>
        {HISTORY_TYPES.map((value) => <option key={value} value={value}>{statusLabel(value)}</option>)}</select></label>}
      <label className="field">{text('todoFilterChat')}<select value={chat} onChange={(event) => { setChat(event.target.value); setSender(''); }}>
        <option value="">{text('todoChatAll')}</option>
        {(page?.chats ?? []).map((item) => <option key={chatKey(item.chatType, item.chatId)} value={chatKey(item.chatType, item.chatId)}>{item.chatTitle || text('todoUnknownChat')}</option>)}</select></label>
      {chat !== '' && <label className="field">{text('todoFilterSender')}<select value={sender} onChange={(event) => setSender(event.target.value)}>
        <option value="">{text('todoSenderAll')}</option>
        {(page?.senders ?? []).map((item) => <option key={item.senderId} value={item.senderId}>{senderOf(item.senderName, item.senderId)}</option>)}</select></label>}
    </div>
    {page && page.todos.length === 0 && <p className="empty">{text('todoEmpty')}</p>}
    {selectable.length > 0 && <div className="todo-batch-bar">
      <label className="todo-select-all"><input type="checkbox" ref={selectAllRef} checked={allSelected} disabled={actionBusy}
        onChange={(event) => setSelected(event.target.checked ? new Set(selectable.map((todo) => todo.todoId)) : new Set())} />{text('todoSelectAll')}</label>
      <span className="muted">{text('todoSelectedCount', { arg0: selectedCount })}</span>
      <button type="button" disabled={actionBusy || selectedCount === 0} onClick={() => void changeSelected('done')}>{text('todoBatchDone')}</button>
      <button type="button" disabled={actionBusy || selectedUnpinnedCount === 0} onClick={() => void changeSelected('dismissed')}>{text('todoBatchDismiss')}</button>
      <button type="button" disabled={actionBusy || selectedUnpinnedCount === 0} onClick={() => void changeSelected('archived')}>{text('todoBatchArchive')}</button>
    </div>}
    <ul className="todo-list">{(page?.todos ?? []).map((todo) => <li className="todo-row" key={todo.todoId} data-status={todo.status}>
      <div className="todo-meta">
        {tab === 'open' && todo.status === 'open' && <input type="checkbox" className="todo-select" aria-label={text('todoSelectOne', { arg0: todo.text })}
          checked={selected.has(todo.todoId)} disabled={actionBusy} onChange={(event) => toggleOne(todo.todoId, event.target.checked)} />}
        <strong>{todo.chatTitle || text('todoUnknownChat')}</strong>
        <span className="todo-sender">{senderOf(todo.senderName, todo.senderId)}</span>
        <span className="badge">{sourceLabel(todo.source)}</span>
        {todo.pinnedAt !== null && <span className="badge todo-pinned-badge">{text('todoPinned')}</span>}
        {todo.status !== 'open' && <span className="badge">{statusLabel(todo.status)}</span>}
        <time className="muted" dateTime={todo.createdAt}>{formatTime(todo.createdAt)}</time>
        {todo.closedAt && <span className="muted todo-closed-at">{text('todoClosedAt', { arg0: formatTime(todo.closedAt) })}</span>}
      </div>
      <p className="todo-text">{todo.text}</p>
      {todo.merged && todo.merged.length > 0 && <div className="todo-merged">
        <button type="button" className="todo-merged-toggle" aria-expanded={expanded.has(todo.todoId)} onClick={() => toggleExpanded(todo.todoId)}>
          {expanded.has(todo.todoId) ? '▾ ' : '▸ '}{text('todoMergedCount', { arg0: todo.merged.length })}</button>
        {expanded.has(todo.todoId) && <ul className="todo-merged-list">{todo.merged.map((message) => <li key={message.todoId}>
          <span className="todo-merged-meta"><strong>{senderOf(message.senderName ?? todo.senderName, todo.senderId)}</strong> <time className="muted" dateTime={message.createdAt}>{formatTime(message.createdAt)}</time></span>
          <span className="todo-merged-text">{message.text}</span></li>)}</ul>}
      </div>}
      {todo.status === 'skipped' && todo.judgeReason && <p className="muted todo-judge-reason">{text('todoJudgeReason', { arg0: todo.judgeReason })}</p>}
      <div className="button-row">
        {todo.status === 'open'
          ? <><button type="button" disabled={busyId !== null} onClick={() => void change(todo, 'done')}>{text('todoActionDone')}</button>
            <button type="button" disabled={busyId !== null || todo.pinnedAt !== null} onClick={() => void change(todo, 'dismissed')}>{text('todoActionDismiss')}</button>
            <button type="button" disabled={busyId !== null || todo.pinnedAt !== null} onClick={() => void change(todo, 'archived')}>{text('todoActionArchive')}</button>
            <button type="button" aria-pressed={todo.pinnedAt !== null} disabled={busyId !== null} onClick={() => void togglePin(todo)}>
              {todo.pinnedAt !== null ? text('todoActionUnpin') : text('todoActionPin')}</button></>
          : todo.status === 'skipped'
            ? <button type="button" disabled={busyId !== null} onClick={() => void change(todo, 'open')}>{text('todoActionAddTodo')}</button>
            : <button type="button" disabled={busyId !== null} onClick={() => void change(todo, 'open')}>{text('todoActionReopen')}</button>}
        <button type="button" onClick={() => onOpenChat(newestMessageTodo(todo))}>{text('todoActionOpenChat')}</button>
      </div>
    </li>)}</ul>
    {tab === 'open' && <form className="todo-add panel" onSubmit={(event) => void add(event)}>
      <h2>{text('todoAddTitle')}</h2>
      <label className="field">{text('todoAddChat')}<select value={addChat} onChange={(event) => setAddChat(event.target.value)}>
        <option value="">{text('todoAddChoose')}</option>
        {options.map((option) => <option key={option.key} value={option.key}>{option.title || text('todoUnknownChat')}</option>)}</select></label>
      <label className="field">{text('todoAddText')}<textarea value={addText} maxLength={TODO_TEXT_MAX} onChange={(event) => setAddText(event.target.value)} /></label>
      <div className="button-row"><button type="submit" className="primary" disabled={adding || !addChat || addText.trim() === ''}>{text('todoAddSubmit')}</button></div>
    </form>}
  </div>;
}
