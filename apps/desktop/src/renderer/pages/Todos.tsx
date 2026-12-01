import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AppSnapshot, Todo, TodoListFilter, TodoPage, TodoSettableStatus, TodoSource, TodoStatus } from '@line-agent/contracts';
import { TODO_TEXT_MAX } from '@line-agent/contracts';
import type { DesktopApi } from '../../preload/api.js';
import { useDesktopLocale, useDesktopText, useSafeErrorText } from '../desktop-i18n.js';

type Range = '24h' | '72h' | '7d' | 'custom';
type StatusFilter = NonNullable<TodoListFilter['status']> | 'all';
const RANGE_HOURS: Record<Exclude<Range, 'custom'>, number> = { '24h': 24, '72h': 72, '7d': 168 };
const chatKey = (chatType: string, chatId: string): string => JSON.stringify([chatType, chatId]);

/** The groups and rooms that a todo can be added to: one entry for each chat, the Agent account first. */
export function todoChatOptions(accounts: readonly AppSnapshot['accounts'][number][], conversations: readonly AppSnapshot['conversations'][number][]):
  Array<{ key: string; accountId: string; chatType: 'group' | 'room'; chatId: string; title: string }> {
  const rank = (accountId: string) => (accounts.find((account) => account.accountId === accountId)?.productRole === 'AGENT' ? 0 : 1);
  const chosen = new Map<string, { accountId: string; chatType: 'group' | 'room'; chatId: string; title: string }>();
  for (const conversation of [...conversations].sort((left, right) => rank(left.accountId) - rank(right.accountId))) {
    if (conversation.localOnly || (conversation.chatType !== 'group' && conversation.chatType !== 'room')) continue;
    const key = chatKey(conversation.chatType, conversation.chatId);
    if (!chosen.has(key)) chosen.set(key, { accountId: conversation.accountId, chatType: conversation.chatType, chatId: conversation.chatId, title: conversation.title ?? '' });
  }
  return [...chosen].map(([key, value]) => ({ key, ...value })).sort((left, right) => left.title.localeCompare(right.title));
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
  const [status, setStatus] = useState<StatusFilter>('open');
  const [chat, setChat] = useState('');
  const [page, setPage] = useState<TodoPage | null>(null);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [addChat, setAddChat] = useState('');
  const [addText, setAddText] = useState('');
  const [adding, setAdding] = useState(false);
  const generation = useRef(0);

  const filter = useMemo((): TodoListFilter => {
    const since = range === 'custom'
      ? (customSince && !Number.isNaN(Date.parse(customSince)) ? new Date(customSince).toISOString() : undefined)
      : new Date(Date.now() - RANGE_HOURS[range] * 3_600_000).toISOString();
    const [chatType, chatId] = chat ? JSON.parse(chat) as ['group' | 'room', string] : [];
    return { ...(status !== 'all' ? { status } : {}), ...(since ? { since } : {}), ...(chatType && chatId ? { chat: { chatType, chatId } } : {}) };
    // `revision` makes the time window move on when a new message arrives.
  }, [range, customSince, status, chat, revision]);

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

  const sourceLabel = (source: TodoSource) => ({ mention: text('todoSourceMention'), reply: text('todoSourceReply'), rule: text('todoSourceRule'), agent: text('todoSourceAgent'), admin: text('todoSourceAdmin') })[source];
  const statusLabel = (value: TodoStatus | 'all') => ({ pending: text('todoStatusOpen'), open: text('todoStatusOpen'), skipped: text('todoStatusSkipped'),
    done: text('todoStatusDone'), dismissed: text('todoStatusDismissed'), all: text('todoStatusAll') })[value];
  const formatTime = (iso: string) => new Date(iso).toLocaleString(locale);

  return <div className="page todos-page">
    <header className="page-header compact"><div><div className="page-title-row"><h1 tabIndex={-1} ref={headingRef}>{text('todosPageTitle')}</h1>
      {page && <p>{text('todoOpenCount', { arg0: page.openCount })}</p>}</div></div></header>
    {error && <p role="alert" className="error-banner">{error}</p>}
    <div className="todo-filters">
      <label>{text('todoFilterRange')}<select value={range} onChange={(event) => setRange(event.target.value as Range)}>
        <option value="24h">{text('todoRange24h')}</option><option value="72h">{text('todoRange72h')}</option>
        <option value="7d">{text('todoRange7d')}</option><option value="custom">{text('todoRangeCustom')}</option></select></label>
      {range === 'custom' && <label>{text('todoRangeSince')}<input type="datetime-local" value={customSince} onChange={(event) => setCustomSince(event.target.value)} /></label>}
      <label>{text('todoFilterStatus')}<select value={status} onChange={(event) => setStatus(event.target.value as StatusFilter)}>
        {(['open', 'done', 'dismissed', 'skipped', 'all'] as const).map((value) => <option key={value} value={value}>{statusLabel(value)}</option>)}</select></label>
      <label>{text('todoFilterChat')}<select value={chat} onChange={(event) => setChat(event.target.value)}>
        <option value="">{text('todoChatAll')}</option>
        {(page?.chats ?? []).map((item) => <option key={chatKey(item.chatType, item.chatId)} value={chatKey(item.chatType, item.chatId)}>{item.chatTitle || text('todoUnknownChat')}</option>)}</select></label>
    </div>
    {page && page.todos.length === 0 && <p className="empty">{text('todoEmpty')}</p>}
    <ul className="todo-list">{(page?.todos ?? []).map((todo) => <li className="todo-row" key={todo.todoId} data-status={todo.status}>
      <div className="todo-meta">
        <strong>{todo.chatTitle || text('todoUnknownChat')}</strong>
        <span className="badge">{sourceLabel(todo.source)}</span>
        {todo.status !== 'open' && <span className="badge">{statusLabel(todo.status)}</span>}
        <span className="muted">{todo.senderName || todo.senderId || text('todoUnknownSender')}</span>
        <time className="muted" dateTime={todo.createdAt}>{formatTime(todo.createdAt)}</time>
      </div>
      <p className="todo-text">{todo.text}</p>
      {todo.status === 'skipped' && todo.judgeReason && <p className="muted todo-judge-reason">{text('todoJudgeReason', { arg0: todo.judgeReason })}</p>}
      <div className="button-row">
        {todo.status === 'open'
          ? <><button type="button" disabled={busyId !== null} onClick={() => void change(todo, 'done')}>{text('todoActionDone')}</button>
            <button type="button" disabled={busyId !== null} onClick={() => void change(todo, 'dismissed')}>{text('todoActionDismiss')}</button></>
          : todo.status === 'skipped'
            ? <button type="button" disabled={busyId !== null} onClick={() => void change(todo, 'open')}>{text('todoActionAddTodo')}</button>
            : <button type="button" disabled={busyId !== null} onClick={() => void change(todo, 'open')}>{text('todoActionReopen')}</button>}
        <button type="button" onClick={() => onOpenChat(todo)}>{text('todoActionOpenChat')}</button>
      </div>
    </li>)}</ul>
    <form className="todo-add panel" onSubmit={(event) => void add(event)}>
      <h2>{text('todoAddTitle')}</h2>
      <label>{text('todoAddChat')}<select value={addChat} onChange={(event) => setAddChat(event.target.value)}>
        <option value="">{text('todoAddChoose')}</option>
        {options.map((option) => <option key={option.key} value={option.key}>{option.title || text('todoUnknownChat')}</option>)}</select></label>
      <label>{text('todoAddText')}<textarea value={addText} maxLength={TODO_TEXT_MAX} onChange={(event) => setAddText(event.target.value)} /></label>
      <div className="button-row"><button type="submit" className="primary" disabled={adding || !addChat || addText.trim() === ''}>{text('todoAddSubmit')}</button></div>
    </form>
  </div>;
}
