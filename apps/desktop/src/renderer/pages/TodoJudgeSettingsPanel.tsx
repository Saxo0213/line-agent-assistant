import React, { useEffect, useRef, useState } from 'react';
import { TODO_CRITERIA_LENGTH_MAX, TODO_CRITERIA_NOT_TODO_DEFAULT, TODO_CRITERIA_TODO_DEFAULT, TODO_KEYWORD_COUNT_MAX, TODO_KEYWORD_LENGTH_MAX,
  TodoJudgeSettingsSchema, type TodoJudgeSettings, type TodoJudgeStrictness } from '@line-agent/contracts';
import type { DesktopApi } from '../../preload/api.js';
import { useDesktopText, useSafeErrorText } from '../desktop-i18n.js';
import { TodoAutoCaptureSwitch } from './TodoAutoCaptureSwitch.js';

const STRICTNESS: readonly TodoJudgeStrictness[] = ['lenient', 'normal', 'strict'];
const keywordKey = (value: string): string => value.normalize('NFC').toLowerCase();

/**
 * 判斷設定 (button on the 待辦 page that opens a floating dialog): the auto-capture switch (same value as Settings → System), the capture conditions, the keyword
 * list, the two criteria texts and the strictness. Main validates the settings again with the contract schema. A saved change applies to
 * new candidates only. Closing the dialog keeps the unsaved draft while the page stays open. Renders nothing when the bridge is missing.
 */
export function TodoJudgeSettingsPanel({ api }: { api: DesktopApi }) {
  const text = useDesktopText();
  const safeErrorText = useSafeErrorText();
  const [saved, setSaved] = useState<TodoJudgeSettings | null>(null);
  const [draft, setDraft] = useState<TodoJudgeSettings | null>(null);
  const [keyword, setKeyword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [open, setOpen] = useState(false);
  const openButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (open) closeButton.current?.focus(); }, [open]);
  const close = () => { setOpen(false); openButton.current?.focus(); };
  useEffect(() => {
    let live = true;
    void api.getTodoJudgeSettings?.().then((settings) => { if (live) { setSaved(settings); setDraft(settings); } })
      .catch((failure: unknown) => { if (live) setMessage({ kind: 'error', text: safeErrorText(failure, text('todoJudgeLoadFailed')) }); });
    return () => { live = false; };
    // The load runs once for each bridge object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);
  if (!api.getTodoJudgeSettings || !api.setTodoJudgeSettings) return null;

  const change = (patch: Partial<TodoJudgeSettings>) => { setDraft((current) => current ? { ...current, ...patch } : current); setMessage(null); };
  const trimmedKeyword = keyword.trim();
  const keywordLength = Array.from(trimmedKeyword).length;
  const keywordDuplicate = draft !== null && draft.keywords.some((item) => keywordKey(item) === keywordKey(trimmedKeyword));
  const canAddKeyword = draft !== null && keywordLength >= 1 && keywordLength <= TODO_KEYWORD_LENGTH_MAX && !keywordDuplicate && draft.keywords.length < TODO_KEYWORD_COUNT_MAX;
  function addKeyword(event: React.FormEvent) {
    event.preventDefault();
    if (!draft || !canAddKeyword) return;
    change({ keywords: [...draft.keywords, trimmedKeyword] });
    setKeyword('');
  }

  const valid = draft !== null && TodoJudgeSettingsSchema.safeParse(draft).success;
  const dirty = draft !== null && saved !== null && JSON.stringify(draft) !== JSON.stringify(saved);
  async function save() {
    if (!draft || !valid || busy) return;
    setBusy(true);
    try {
      const stored = await api.setTodoJudgeSettings(TodoJudgeSettingsSchema.parse(draft));
      setSaved(stored);
      setDraft(stored);
      setMessage({ kind: 'ok', text: text('todoJudgeSaved') });
    } catch (failure) { setMessage({ kind: 'error', text: safeErrorText(failure, text('todoJudgeSaveFailed')) }); }
    finally { setBusy(false); }
  }

  const strictnessLabel = (value: TodoJudgeStrictness) => ({ lenient: text('todoJudgeStrictnessLenient'), normal: text('todoJudgeStrictnessNormal'), strict: text('todoJudgeStrictnessStrict') })[value];
  const criteria = (field: 'criteriaTodo' | 'criteriaNotTodo', label: string, fallback: string) => draft && <div className="todo-judge-field">
    <strong id={`todo-judge-${field}-label`}>{label}</strong>
    <textarea value={draft[field]} disabled={busy} aria-labelledby={`todo-judge-${field}-label`} aria-describedby={`todo-judge-${field}-help`} onChange={(event) => change({ [field]: event.target.value })} />
    <div className="todo-judge-field-foot">
      <button type="button" disabled={busy || draft[field] === fallback} onClick={() => change({ [field]: fallback })}>{text('todoJudgeCriteriaReset')}</button>
      <span id={`todo-judge-${field}-help`} className="muted">{text('todoJudgeCriteriaCount', { arg0: Array.from(draft[field]).length, arg1: TODO_CRITERIA_LENGTH_MAX })}</span>
    </div>
  </div>;

  return <>
    <button ref={openButton} type="button" className="todo-judge-open" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>{text('todoJudgeSettingsTitle')}</button>
    {open && <div className="database-modal-scrim" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="panel database-settings-dialog todo-judge-settings" role="dialog" aria-modal="true" aria-labelledby="todo-judge-title"
      onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}>
    <div className="panel-top database-dialog-header"><h2 id="todo-judge-title">{text('todoJudgeSettingsTitle')}</h2>
      <button ref={closeButton} type="button" aria-label={text('close')} onClick={close}>×</button></div>
    {draft && <div className="todo-judge-body">
      <div className="todo-judge-field">
        <strong>{text('todoJudgeCaptureTitle')}</strong>
        <TodoAutoCaptureSwitch api={api} variant="inline" />
        <div className="todo-judge-switches">
          <label><input type="checkbox" role="switch" checked={draft.captureMention} disabled={busy} onChange={(event) => change({ captureMention: event.target.checked })} />{text('todoJudgeCaptureMention')}</label>
          <label><input type="checkbox" role="switch" checked={draft.captureReply} disabled={busy} onChange={(event) => change({ captureReply: event.target.checked })} />{text('todoJudgeCaptureReply')}</label>
        </div>
      </div>
      <div>
        <strong id="todo-keywords-label" className="todo-judge-title">{text('todoJudgeKeywordsTitle')}</strong>
        <form className="todo-keyword-add" onSubmit={addKeyword}>
          <input type="text" value={keyword} aria-labelledby="todo-keywords-label"
            placeholder={text('todoJudgeKeywordPlaceholder')} disabled={busy || draft.keywords.length >= TODO_KEYWORD_COUNT_MAX} onChange={(event) => setKeyword(event.target.value)} />
          <button type="submit" disabled={busy || !canAddKeyword}>{text('todoJudgeKeywordAdd')}</button>
          <span className="muted">{text('todoJudgeKeywordCount', { arg0: draft.keywords.length, arg1: TODO_KEYWORD_COUNT_MAX })}</span>
        </form>
        {draft.keywords.length > 0 && <ul className="todo-keyword-list">{draft.keywords.map((item) => <li key={keywordKey(item)}>
          <span>{item}</span>
          <button type="button" aria-label={text('todoJudgeKeywordRemove', { arg0: item })} disabled={busy}
            onClick={() => change({ keywords: draft.keywords.filter((other) => other !== item) })}>×</button></li>)}</ul>}
      </div>
      {criteria('criteriaTodo', text('todoJudgeCriteriaTodo'), TODO_CRITERIA_TODO_DEFAULT)}
      {criteria('criteriaNotTodo', text('todoJudgeCriteriaNotTodo'), TODO_CRITERIA_NOT_TODO_DEFAULT)}
      <label className="field"><strong>{text('todoJudgeStrictness')}</strong><select value={draft.strictness} disabled={busy} onChange={(event) => change({ strictness: event.target.value as TodoJudgeStrictness })}>
        {STRICTNESS.map((value) => <option key={value} value={value}>{strictnessLabel(value)}</option>)}</select></label>
    </div>}
    {draft && <div className="todo-judge-footer">
      <span className="todo-judge-message">{message && <span role={message.kind === 'error' ? 'alert' : 'status'} className={message.kind === 'error' ? 'error-banner' : 'muted'}>{message.text}</span>}</span>
      <button type="button" className="primary" disabled={busy || !valid || !dirty} onClick={() => void save()}>{text('todoJudgeSave')}</button>
    </div>}
    {!draft && message && <p role="alert" className="error-banner todo-judge-load-error">{message.text}</p>}
    </div></div>}
  </>;
}
