import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentTaskDetail, AgentTaskEventView, AgentTaskIndexRowView, AgentTaskStatus, AgentTaskTriggerView } from '@line-agent/contracts';
import type { DesktopApi } from '../../preload/api.js';
import { useDesktopLocale } from '../desktop-i18n.js';
import { tasksTextFor, type TasksCopyKey } from '../../desktop-tasks-copy.js';

type Filter = 'open' | 'all';
type Text = (key: TasksCopyKey, values?: Record<string, unknown>) => string;

const REFRESH_MS = 15_000;
/** The notebook limit of one task (AGENT_TASK_NOTES_MAX of the database package). */
const NOTES_MAX = 50;

const STATUS_KEYS: Record<AgentTaskStatus, TasksCopyKey> = {
  planned: 'statusPlanned', working: 'statusWorking', waiting: 'statusWaiting', needs_you: 'statusNeedsYou', done: 'statusDone', canceled: 'statusCanceled',
};
const TRIGGER_KEYS: Record<AgentTaskTriggerView['kind'], TasksCopyKey> = {
  message: 'triggerMessage', timer: 'triggerTimer', recurring: 'triggerRecurring', deadline: 'triggerDeadline',
};
const OUTCOME_KEYS = { done: 'outcomeDone', refused: 'outcomeRefused', blocked: 'outcomeBlocked', canceled: 'outcomeCanceled' } as const satisfies Record<string, TasksCopyKey>;
const REPORT_KEYS = { none: 'reportNone', pending: 'reportPending', sent: 'reportSent', failed: 'reportFailed' } as const satisfies Record<string, TasksCopyKey>;
const EVENT_KEYS: Record<AgentTaskEventView['kind'], TasksCopyKey> = {
  made: 'eventMade', edited: 'eventEdited', status: 'eventStatus', stage: 'eventStage', asked: 'eventAsked', answered: 'eventAnswered',
  trigger: 'eventTrigger', wake: 'eventWake', closed: 'eventClosed',
};
const ACTOR_KEYS = { agent: 'actorAgent', admin: 'actorAdmin', system: 'actorSystem' } as const satisfies Record<string, TasksCopyKey>;
const CHANGED_KEYS: Record<string, TasksCopyKey> = { goal: 'changedGoal', doneMeans: 'changedDoneMeans', limits: 'changedLimits' };
const TRIGGER_ACTION_KEYS: Record<string, TasksCopyKey> = { added: 'triggerActionAdded', updated: 'triggerActionUpdated', removed: 'triggerActionRemoved', fired: 'triggerActionFired' };
const WAKE_KEYS: Record<string, TasksCopyKey> = {
  created: 'wakeCreated', message: 'wakeMessage', timer: 'wakeTimer', recurring: 'wakeRecurring', deadline: 'wakeDeadline', answer: 'wakeAnswer', requirement: 'wakeRequirement',
};
const DAY_KEYS = ['day0', 'day1', 'day2', 'day3', 'day4', 'day5', 'day6'] as const;

const pad = (value: number): string => String(value).padStart(2, '0');
/** Local time as `M/D HH:mm`. */
export function formatTaskTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const firstLine = (value: string): string => value.split(/\r?\n/).find((line) => line.trim() !== '') ?? '';

function describeRecurrence(recurrence: NonNullable<AgentTaskTriggerView['recurrence']>, text: Text): string {
  switch (recurrence.kind) {
    case 'interval': return text('recurrenceInterval', { arg0: recurrence.everyMinutes });
    case 'cron': return text('recurrenceCron', { arg0: recurrence.expression });
    case 'daily': return text('recurrenceDaily', { arg0: recurrence.time });
    case 'weekly': return text('recurrenceWeekly', { arg0: [...recurrence.days].sort((a, b) => a - b).map((day) => text(DAY_KEYS[day]!)).join(text('listSeparator')), arg1: recurrence.time });
    case 'once': return text('triggerDue', { arg0: formatTaskTime(recurrence.at) });
    case 'message': return '';
  }
}

/** The main fields of one trigger on one line. */
export function describeTrigger(trigger: AgentTaskTriggerView, text: Text): string {
  const parts: string[] = [];
  if (trigger.kind === 'message') {
    const filter = trigger.filter ?? {};
    const keywords = Array.isArray(filter.keywords) ? filter.keywords.filter((item): item is string => typeof item === 'string') : [];
    if (keywords.length > 0) parts.push(text('filterKeywords', { arg0: keywords.join(text('listSeparator')) }));
    if (Array.isArray(filter.senders) && filter.senders.length > 0) parts.push(text('filterSenders', { arg0: filter.senders.length }));
    if (Array.isArray(filter.chats) && filter.chats.length > 0) parts.push(text('filterChats', { arg0: filter.chats.length }));
    if (filter.mentionAgent === true) parts.push(text('filterMention'));
    if (filter.replyToAgent === true) parts.push(text('filterReply'));
  } else if (trigger.kind === 'recurring') {
    if (trigger.recurrence) parts.push(describeRecurrence(trigger.recurrence, text));
    if (trigger.nextFireAt) parts.push(text('triggerNext', { arg0: formatTaskTime(trigger.nextFireAt) }));
  } else if (trigger.dueAt) {
    parts.push(text('triggerDue', { arg0: formatTaskTime(trigger.dueAt) }));
  }
  if (trigger.note) parts.push(trigger.note);
  return parts.join(' · ');
}

/** The main text of one event, by kind. Empty when the event carries no text. */
export function describeEvent(event: AgentTaskEventView, text: Text): string {
  const data = event.data;
  switch (event.kind) {
    case 'made': return str(data.goal);
    case 'edited': {
      const changed = Array.isArray(data.changed) ? data.changed.map((key) => CHANGED_KEYS[String(key)]).filter((key): key is TasksCopyKey => key !== undefined).map((key) => text(key)) : [];
      return changed.join(text('listSeparator'));
    }
    case 'status': case 'stage': {
      const transition = typeof data.from === 'string' && typeof data.to === 'string' && data.from in STATUS_KEYS && data.to in STATUS_KEYS
        ? `${text(STATUS_KEYS[data.from as AgentTaskStatus])} → ${text(STATUS_KEYS[data.to as AgentTaskStatus])}` : '';
      return [transition, str(data.stageNote)].filter(Boolean).join(' · ');
    }
    case 'asked': {
      const ask = data.ask as { context?: unknown; questions?: Array<{ prompt?: unknown }> } | undefined;
      if (ask && typeof ask === 'object') return str(ask.context) || str(ask.questions?.[0]?.prompt);
      return str(data.text);
    }
    case 'answered': return str(data.text);
    case 'trigger': {
      const action = TRIGGER_ACTION_KEYS[str(data.action)];
      const kind = TRIGGER_KEYS[str(data.kind) as AgentTaskTriggerView['kind']];
      return [action ? text(action) : '', kind ? text(kind) : ''].filter(Boolean).join(' ');
    }
    case 'wake': {
      const reason = WAKE_KEYS[str(data.reason)];
      return reason ? text(reason) : '';
    }
    case 'closed': {
      const outcome = str(data.outcome) in OUTCOME_KEYS ? text(OUTCOME_KEYS[str(data.outcome) as keyof typeof OUTCOME_KEYS]) : '';
      return [outcome, str(data.closeNote)].filter(Boolean).join(' · ');
    }
  }
}

function StatusBadge({ status, text }: { status: AgentTaskStatus; text: Text }) {
  return <span className={`badge tasks-badge tasks-status-${status}`}>{text(STATUS_KEYS[status])}</span>;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="tasks-field"><dt>{label}</dt><dd>{children}</dd></div>;
}

function AskView({ ask, text }: { ask: AgentTaskDetail['openAsks'][number]; text: Text }) {
  if (!ask.ask) return <li className="tasks-ask"><p className="tasks-pre">{ask.text}</p><time className="muted" dateTime={ask.createdAt}>{formatTaskTime(ask.createdAt)}</time></li>;
  return <li className="tasks-ask">
    {ask.ask.context && <p className="tasks-pre">{ask.ask.context}</p>}
    <ol className="tasks-questions">{ask.ask.questions.map((question, index) => <li key={index}>
      <span className="tasks-pre">{question.prompt}</span>
      <ol className="tasks-options">{question.options.map((option, at) => <li key={at}>
        <span className="tasks-pre">{option.label}{question.recommended === at ? text('askRecommended') : ''}</span>
        {option.detail && <span className="muted tasks-pre"> {option.detail}</span>}
      </li>)}</ol>
    </li>)}</ol>
    <time className="muted" dateTime={ask.createdAt}>{formatTaskTime(ask.createdAt)}</time>
  </li>;
}

function TaskDetail({ detail, text }: { detail: AgentTaskDetail; text: Text }) {
  const { task } = detail;
  const hasRequirement = Boolean(task.doneMeans || task.limits);
  const hasClose = Boolean(task.closeOutcome || task.closeNote || task.closedAt) || task.reportState !== 'none';
  return <article className="tasks-detail" aria-label={`#${task.number}`}>
    <header className="tasks-detail-head">
      <h2 className="tasks-pre"><span className="muted">#{task.number}</span> {task.goal}</h2>
      <StatusBadge status={task.status} text={text} />
    </header>
    {hasRequirement && <section><h3>{text('secRequirement')}</h3><dl>
      {task.doneMeans && <Field label={text('doneMeans')}><span className="tasks-pre">{task.doneMeans}</span></Field>}
      {task.limits && <Field label={text('limits')}><span className="tasks-pre">{task.limits}</span></Field>}
    </dl></section>}
    <section><h3>{text('secProgress')}</h3><dl>
      {task.stageNote && <Field label={text('stageNote')}><span className="tasks-pre">{task.stageNote}</span></Field>}
      {task.statusLine && <Field label={text('statusLine')}><span className="tasks-pre">{task.statusLine}</span></Field>}
      {task.stageAt && <Field label={text('stageAt')}><time dateTime={task.stageAt}>{formatTaskTime(task.stageAt)}</time></Field>}
      {task.nextWakeAt && <Field label={text('nextWake')}><time dateTime={task.nextWakeAt}>{formatTaskTime(task.nextWakeAt)}</time></Field>}
      <Field label={text('deadline')}><time dateTime={task.deadlineAt}>{formatTaskTime(task.deadlineAt)}</time></Field>
      <Field label={text('wakeCount')}>{task.wakeCount}</Field>
    </dl></section>
    {detail.openAsks.length > 0 && <section><h3>{text('secAsks')}</h3>
      <ul className="tasks-plain-list">{detail.openAsks.map((ask) => <AskView key={ask.eventId} ask={ask} text={text} />)}</ul></section>}
    {detail.notes.length > 0 && <section><h3>{text('secNotes')} <span className="muted">{text('notesCount', { arg0: detail.notes.length, arg1: NOTES_MAX })}</span></h3>
      <dl>{detail.notes.map((note) => <Field key={note.key} label={note.key}>
        <span className="tasks-pre">{note.value}</span> <time className="muted" dateTime={note.updatedAt}>{formatTaskTime(note.updatedAt)}</time></Field>)}</dl></section>}
    {detail.triggers.length > 0 && <section><h3>{text('secTriggers')}</h3>
      <ul className="tasks-plain-list">{detail.triggers.map((trigger) => <li key={trigger.triggerId} className="tasks-trigger">
        <span className="badge">{text(TRIGGER_KEYS[trigger.kind])}</span>
        {!trigger.enabled && <span className="badge">{text('triggerDisabled')}</span>}
        <span className="tasks-clip">{describeTrigger(trigger, text)}</span>
      </li>)}</ul></section>}
    {hasClose && <section><h3>{text('secClose')}</h3><dl>
      {task.closeOutcome && <Field label={text('closeOutcome')}>{text(OUTCOME_KEYS[task.closeOutcome])}</Field>}
      {task.closeNote && <Field label={text('closeNote')}><span className="tasks-pre">{task.closeNote}</span></Field>}
      {task.closedAt && <Field label={text('closedAt')}><time dateTime={task.closedAt}>{formatTaskTime(task.closedAt)}</time></Field>}
      <Field label={text('reportState')}>{text(REPORT_KEYS[task.reportState])}</Field>
    </dl></section>}
    {detail.events.length > 0 && <section><h3>{text('secEvents')}</h3>
      <ul className="tasks-plain-list">{detail.events.map((event) => <li key={event.eventId} className="tasks-event">
        <time className="muted" dateTime={event.createdAt}>{formatTaskTime(event.createdAt)}</time>
        <span className="badge">{text(EVENT_KEYS[event.kind])}</span>
        <span className="muted">{text(ACTOR_KEYS[event.actor.kind])}</span>
        <span className="tasks-clip tasks-clip-2">{describeEvent(event, text)}</span>
      </li>)}</ul></section>}
  </article>;
}

/** The 任務 page: the Agent tasks from the local database. Read only; no request reaches LINE. */
export function Tasks({ api, headingRef }: { api: DesktopApi; headingRef: React.RefObject<HTMLHeadingElement | null> }) {
  const locale = useDesktopLocale();
  const text: Text = useCallback((key, values) => tasksTextFor(locale, key, values), [locale]);
  const [filter, setFilter] = useState<Filter>('open');
  const [items, setItems] = useState<AgentTaskIndexRowView[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [listFailed, setListFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const [detail, setDetail] = useState<{ number: number; data: AgentTaskDetail | null } | null>(null);
  const [detailFailed, setDetailFailed] = useState(false);
  const listToken = useRef(0);
  const moreToken = useRef(0);
  const detailToken = useRef(0);
  const cursorRef = useRef<string | null>(null);
  const movedPastFirstPage = useRef(false);
  const selectedRef = useRef<number | null>(null);
  const filterRef = useRef<Filter>('open');
  selectedRef.current = selected;
  filterRef.current = filter;

  const loadList = useCallback(async (mode: 'reset' | 'refresh') => {
    const token = ++listToken.current;
    const requested = filterRef.current;
    if (mode === 'reset') { movedPastFirstPage.current = false; cursorRef.current = null; setItems(null); setNextCursor(null); setListFailed(false); }
    try {
      const result = await api.listAgentTasks({ status: requested });
      if (listToken.current !== token) return;
      const merge = mode === 'refresh' && movedPastFirstPage.current;
      setItems((previous) => {
        if (!merge || !previous) return result.items;
        const known = new Set(result.items.map((item) => item.taskId));
        const oldest = result.items[result.items.length - 1];
        return [...result.items, ...previous.filter((item) => !known.has(item.taskId) && (!oldest || item.lastActivityAt <= oldest.lastActivityAt))];
      });
      if (!merge) { cursorRef.current = result.nextCursor; setNextCursor(result.nextCursor); }
      setListFailed(false);
    } catch {
      if (listToken.current === token) setListFailed(true);
    }
  }, [api]);

  const loadMore = useCallback(async () => {
    const cursor = cursorRef.current;
    if (cursor === null) return;
    const token = ++moreToken.current;
    const list = listToken.current;
    setLoadingMore(true);
    try {
      const result = await api.listAgentTasks({ status: filterRef.current, cursor });
      if (moreToken.current !== token || listToken.current !== list) return;
      movedPastFirstPage.current = true;
      setItems((previous) => {
        const known = new Set((previous ?? []).map((item) => item.taskId));
        return [...(previous ?? []), ...result.items.filter((item) => !known.has(item.taskId))];
      });
      cursorRef.current = result.nextCursor; setNextCursor(result.nextCursor);
    } catch {
      if (moreToken.current === token && listToken.current === list) setListFailed(true);
    } finally {
      if (moreToken.current === token) setLoadingMore(false);
    }
  }, [api]);

  const loadDetail = useCallback(async (taskNumber: number, reset: boolean) => {
    const token = ++detailToken.current;
    if (reset) { setDetail(null); setDetailFailed(false); }
    try {
      const data = await api.getAgentTask(taskNumber);
      if (detailToken.current !== token) return;
      setDetail({ number: taskNumber, data }); setDetailFailed(false);
    } catch {
      if (detailToken.current === token) setDetailFailed(true);
    }
  }, [api]);

  useEffect(() => { void loadList('reset'); }, [filter, loadList]);
  useEffect(() => {
    const timer = window.setInterval(() => {
      void loadList('refresh');
      if (selectedRef.current !== null) void loadDetail(selectedRef.current, false);
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [loadList, loadDetail]);
  useEffect(() => () => { listToken.current++; moreToken.current++; detailToken.current++; }, []);

  const select = (number: number) => { setSelected(number); void loadDetail(number, true); };
  const refresh = () => { void loadList('refresh'); if (selected !== null) void loadDetail(selected, false); };
  const retry = () => { if (items === null) void loadList('reset'); else void loadList('refresh'); if (selected !== null) void loadDetail(selected, detail === null); };

  return <div className="page tasks-page">
    <header className="page-header compact"><div><div className="page-title-row"><h1 tabIndex={-1} ref={headingRef}>{text('title')}</h1></div></div></header>
    <div className="tasks-layout">
      <section className="tasks-list-pane" aria-label={text('listLabel')}>
        <div className="tasks-toolbar">
          <div className="segmented tasks-filter" role="group" aria-label={text('filterLabel')}>
            {(['open', 'all'] as const).map((value) => <button key={value} type="button" className={filter === value ? 'active' : ''} aria-pressed={filter === value}
              onClick={() => { if (filter !== value) setFilter(value); }}>{text(value === 'open' ? 'filterOpen' : 'filterAll')}</button>)}
          </div>
          <button type="button" onClick={refresh}>{text('refresh')}</button>
        </div>
        {listFailed && <p role="alert" className="error-banner"><span>{text('loadFailed')}</span><button type="button" onClick={retry}>{text('retry')}</button></p>}
        {items === null && !listFailed && <p className="empty" role="status">{text('loading')}</p>}
        {items !== null && items.length === 0 && !listFailed && <p className="empty">{text('empty')}</p>}
        {items !== null && items.length > 0 && <ul className="tasks-list">{items.map((item) => <li key={item.taskId}>
          <button type="button" className={selected === item.number ? 'tasks-row selected' : 'tasks-row'} aria-current={selected === item.number ? 'true' : undefined} onClick={() => select(item.number)}>
            <span className="tasks-row-top"><span className="tasks-row-number">#{item.number}</span><span className="tasks-row-goal">{item.goal}</span></span>
            <span className="tasks-row-mid"><StatusBadge status={item.status} text={text} /><time className="muted" dateTime={item.lastActivityAt}>{formatTaskTime(item.lastActivityAt)}</time></span>
            {item.statusLine && <span className="tasks-row-line muted">{item.statusLine}</span>}
          </button>
        </li>)}</ul>}
        {nextCursor !== null && <div className="tasks-more"><button type="button" disabled={loadingMore} onClick={() => void loadMore()}>{text('loadMore')}</button></div>}
      </section>
      <section className="tasks-detail-pane">
        {selected === null && <p className="empty">{text('selectPrompt')}</p>}
        {selected !== null && detailFailed && <p role="alert" className="error-banner"><span>{text('detailFailed')}</span><button type="button" onClick={retry}>{text('retry')}</button></p>}
        {selected !== null && !detailFailed && detail === null && <p className="empty" role="status">{text('loading')}</p>}
        {selected !== null && detail !== null && detail.number === selected && detail.data === null && <p className="empty">{text('detailMissing')}</p>}
        {selected !== null && detail !== null && detail.number === selected && detail.data !== null && <TaskDetail detail={detail.data} text={text} />}
      </section>
    </div>
  </div>;
}
