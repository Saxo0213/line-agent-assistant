import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { AgentProvider, AgentSchedule, AgentScheduleSendTarget, AgentScheduleTarget, AgentScheduleTargetOption, ProviderStatus } from '@line-agent/contracts';
import type { DesktopApi } from '../../preload/api.js';
import { useDesktopLocale } from '../desktop-i18n.js';
import { scheduleTextFor, type ScheduleCopyKey } from '../../desktop-schedule-copy.js';
import { ChatCombobox, KeywordInput, type Text } from './ScheduleFields.js';
import {
  AGENT_SCHEDULE_KEYWORDS_MAX, AGENT_SCHEDULE_KEYWORD_MAX, AGENT_SCHEDULE_MAX_TARGETS, AGENT_SCHEDULE_MESSAGE_MAX, AGENT_SCHEDULE_PROMPT_MAX, AGENT_SCHEDULE_TITLE_MAX,
  AGENT_SCHEDULE_RESIDENT_RESTART_MAX_HOURS, AGENT_SCHEDULE_RESIDENT_RESTART_MIN_HOURS, canBeResident,
  buildPreviewInput, buildScheduleInput, defaultFormState, formStateFromSchedule, formUsesLlm, isProgramTask, previewNextFire, recurrenceFromForm, shortWall, targetKeyOf, taskChangePatch,
  type FormError, type FormErrors, type RecurrenceKind, type ScheduleAccountRoles, type ScheduleFormState,
} from '../scheduleForm.js';
import { AGENT_ROOM_ID, AGENT_SCHEDULE_DEFAULT_TIMEZONE, AGENT_SCHEDULE_JITTER_MAX_MINUTES, AGENT_SCHEDULE_MENTION_MEMBERS_MAX, AGENT_SCHEDULE_RESIDENT_RESTART_DEFAULT_HOURS, type AgentScheduleCreateInput } from '@line-agent/contracts';
import { readAgentProvider } from '../agentProviderMemory.js';
import { KIND_TASKS, hasLlmRule, kindOfTask, type ScheduleKind } from '../scheduleRules.js';
import { ScheduleRulesEditor } from './ScheduleRulesEditor.js';
import { NewMessagesPreview } from './ScheduleNewMessagesPreview.js';
import { ScheduleForwardSender } from './ScheduleForwardSender.js';
import { PROVIDER_OPTIONS, providerLabel } from '../providerLabel.js';
import { ScheduleMentionMembers } from './ScheduleMentionMembers.js';

/** Providers the Agent room can run a job with (signed in, or status not yet known); all of them while the status list is empty. */
export function availableProviders(providers: readonly ProviderStatus[] | undefined): AgentProvider[] {
  if (!providers || providers.length === 0) return [...PROVIDER_OPTIONS];
  return PROVIDER_OPTIONS.filter((provider) => { const status = providers.find((item) => item.provider === provider)?.status; return status === 'logged_in' || status === 'unknown'; });
}

/** The provider a new schedule starts with: the one the Agent room remembers (when still available), else the app default. Read-only: never writes the room's memory. */
export function roomProvider(defaultProvider: AgentProvider, providers: readonly ProviderStatus[] | undefined): AgentProvider {
  return readAgentProvider({ accountId: AGENT_ROOM_ID, chatType: 'direct', chatId: AGENT_ROOM_ID }, availableProviders(providers)) ?? defaultProvider;
}

const KINDS: RecurrenceKind[] = ['once', 'daily', 'weekly', 'interval', 'cron'];
const KIND_KEYS: Record<RecurrenceKind, ScheduleCopyKey> = { message:'forwardEvent',once: 'kindOnce', daily: 'kindDaily', weekly: 'kindWeekly', interval: 'kindInterval', cron: 'kindCron' };
const DAY_KEYS = ['day0', 'day1', 'day2', 'day3', 'day4', 'day5', 'day6'] as const;
const TASKS = [['custom', 'taskCustom', 'taskHintCustom'], ['summary', 'taskSummary', 'taskHintSummary'], ['keyword_digest', 'taskKeywordDigest', 'taskHintKeywordDigest'],
  ['message', 'taskMessage', 'taskHintMessage'], ['new_messages', 'taskNewMessages', 'taskHintNewMessages'],['message_forward','taskForward','forwardHint']] as const;
const SCHEDULE_KINDS = [['program', 'kindProgram', 'kindHintProgram'], ['agent', 'kindAgent', 'kindHintAgent']] as const satisfies ReadonlyArray<readonly [ScheduleKind, ScheduleCopyKey, ScheduleCopyKey]>;


/** The pickers hand out read targets; the delivery picker lists direct, group, room and community chats. A community stays a community. Any other type (a thread) gives null: it never becomes a direct chat. */
const toSendTarget = (target: AgentScheduleTarget): AgentScheduleSendTarget | null => {
  const chatType = target.chatType;
  if (chatType !== 'direct' && chatType !== 'group' && chatType !== 'room' && chatType !== 'community') return null;
  return { ...target, chatType };
};

export type ScheduleFormResult = { ok: true } | { ok: false; message: string };

/** Create/edit dialog. `onSubmit` resolves with the localized server error, if any. */
export function ScheduleForm({ api, schedule, defaultProvider, providers, accounts, onSubmit, onClose, onDelete, history }: {
  api: DesktopApi; schedule: AgentSchedule | null; defaultProvider: AgentProvider; providers?: readonly ProviderStatus[];
  /** The accounts with their roles; stored account references become live account ids in the form. */
  accounts?: ScheduleAccountRoles;
  onSubmit: (input: AgentScheduleCreateInput) => Promise<ScheduleFormResult>; onClose: () => void;
  /** Existing schedule only: asks the page to confirm and delete it. */
  onDelete?: (element: HTMLElement) => void;
  /** Existing schedule only: the run history section. */
  history?: React.ReactNode;
}) {
  const locale = useDesktopLocale();
  const text: Text = (key, values) => scheduleTextFor(locale, key, values);
  const [form, setForm] = useState<ScheduleFormState>(() => schedule ? formStateFromSchedule(schedule, accounts) : defaultFormState(roomProvider(defaultProvider, providers)));
  const [pendingKeyword, setPendingKeyword] = useState('');
  const [attempted, setAttempted] = useState(false);
  const [previewTried, setPreviewTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState('');
  const titleRef = useRef<HTMLInputElement>(null);
  const savingRef = useRef(false);
  const dialogRef = useRef<HTMLElement>(null);
  const [initialJson] = useState(() => JSON.stringify(form));
  const [failTick, setFailTick] = useState(0);
  const ids = { messageText: useId(), title: useId(), prompt: useId(), focus: useId(), time: useId(), once: useId(), minutes: useId(), anchor: useId(), cron: useId(), lookback: useId(), provider: useId(), jitter: useId(), heading: useId(), enabled: useId(), agentPrompt: useId(), residentHours: useId() };
  const errorIds = { messageText: useId(), title: useId(), prompt: useId(), targets: useId(), keywords: useId(), rules: useId(), focus: useId(), recurrence: useId(), window: useId(), delivery: useId(), mention: useId(), actions: useId(), agentPrompt: useId(), agentTarget: useId(), residentHours: useId() };
  // A new_messages form that loses its last llm rule hides the resident fields and clears them.
  const set = (patch: Partial<ScheduleFormState>) => {
    setForm((current) => {
      const merged = { ...current, ...patch };
      return merged.taskType === 'new_messages' && !hasLlmRule(merged.newMessages)
        ? { ...merged, resident: false, residentHours: String(AGENT_SCHEDULE_RESIDENT_RESTART_DEFAULT_HOURS) } : merged;
    });
    setServerError('');
  };

  useEffect(() => { titleRef.current?.focus(); }, []);
  // After a failed submit the first invalid field takes focus.
  useEffect(() => { if (failTick > 0) dialogRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(); }, [failTick]);
  const dirty = JSON.stringify(form) !== initialJson || pendingKeyword.trim().length > 0;
  const trapTab = (event: React.KeyboardEvent) => {
    const root = dialogRef.current;
    if (event.key !== 'Tab' || !root) return;
    const items = Array.from(root.querySelectorAll<HTMLElement>('button, input, select, textarea, [tabindex]')).filter((item) => !item.hasAttribute('disabled') && item.getAttribute('tabindex') !== '-1');
    if (items.length === 0) return;
    const first = items[0]!; const last = items[items.length - 1]!;
    const activeElement = document.activeElement;
    if (event.shiftKey && (activeElement === first || !root.contains(activeElement))) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (activeElement === last || !root.contains(activeElement))) { event.preventDefault(); first.focus(); }
  };
  const liveRecurrence = useMemo(() => recurrenceFromForm(form), [form]);
  const next = useMemo(() => previewNextFire(form), [form]);
  // Re-validate after the first submit attempt; a cron error is also shown while typing.
  const current = useMemo(() => buildScheduleInput(form), [form]);
  const visible: FormErrors = attempted ? (current.errors ?? {}) : (form.kind === 'cron' && 'error' in liveRecurrence && form.cron.trim() ? { recurrence: liveRecurrence.error } : {});
  // A failed preview shows only the errors of the rules and the time range, not the other fields.
  if (!attempted && previewTried && current.errors) {
    if (current.errors.rules) visible.rules = current.errors.rules;
    if (current.errors.window) visible.window = current.errors.window;
  }
  const ruleErrors = attempted || previewTried ? current.ruleErrors?.fields ?? {} : {};
  const scheduleKind = kindOfTask(form.taskType);
  // Only the providers the Agent room offers: signed in (or not yet known). A saved schedule keeps its own provider in the list.
  const providerOptions = PROVIDER_OPTIONS.filter((provider) => provider === form.provider || availableProviders(providers).includes(provider));
  const isMessage = form.taskType === 'message';
  const isForward=form.taskType==='message_forward';
  const isImageText=isForward&&form.forwardMode==='image_text';
  const isNewMessages = form.taskType === 'new_messages';
  const isProgram = isProgramTask(form.taskType);
  const usesLlm = formUsesLlm(form);
  const showsWindow = !isMessage && !isForward && (form.taskType !== 'custom' || form.targets.length > 0);
  const promptLength = form.prompt.trim().length;
  const messageLength = form.messageText.trim().length;
  const agentPromptLength = form.agentPrompt.trim().length;
  const zone = form.timezone === AGENT_SCHEDULE_DEFAULT_TIMEZONE ? '' : form.timezone;
  const nextLine = next ? (zone ? text('nextPreviewZone', { arg0: shortWall(next.toISOString(), form.timezone), arg1: zone }) : text('nextPreview', { arg0: shortWall(next.toISOString(), form.timezone) }))
    : 'recurrence' in liveRecurrence ? text('nextPreviewNone') : '';
  const choose = (value: boolean, label: ScheduleCopyKey, onClick: () => void, extra?: string) => <button type="button" role="radio" aria-checked={value} className={value ? 'active' : undefined} onClick={onClick}>{text(label)}{extra}</button>;
  const onceDate = form.onceAt.slice(0, 10);
  const onceTime = form.onceAt.slice(11, 16);

  /** First use of the Agent action: the administrator's direct chat is the output chat, when the list has it. A chat that the user picked first is kept. */
  function defaultAgentTarget() {
    if (form.agentTarget) return;
    void api.listAgentScheduleTargets('', 20, 'delivery').then((items) => {
      const admin = items.find((item) => item.role === 'primary_admin');
      const adminTarget = admin ? toSendTarget(admin) : null;
      if (adminTarget) setForm((current) => current.agentTarget ? current : { ...current, agentTarget: adminTarget });
    }, () => undefined);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (savingRef.current) return;
    let candidate = form;
    if (form.taskType === 'keyword_digest' && pendingKeyword.trim()) {
      const keyword = pendingKeyword.trim().slice(0, AGENT_SCHEDULE_KEYWORD_MAX);
      if (!form.keywords.includes(keyword) && form.keywords.length < AGENT_SCHEDULE_KEYWORDS_MAX) candidate = { ...form, keywords: [...form.keywords, keyword] };
      setForm(candidate); setPendingKeyword('');
    }
    setAttempted(true);
    const built = buildScheduleInput(candidate);
    if (!built.input) { setFailTick((tick) => tick + 1); return; }
    savingRef.current = true; setSaving(true); setServerError('');
    try {
      const result = await onSubmit(built.input);
      if (!result.ok) setServerError(result.message);
    } finally { savingRef.current = false; setSaving(false); }
  }

  const err = (field: keyof FormErrors, id: string) => {
    const error = visible[field];
    return error ? <p id={id} role="alert" className="schedule-error">{text(error.key, error.values)}</p> : null;
  };
  const invalid = (field: keyof FormErrors, id: string) => {
    const hasError = visible[field];
    return hasError ? { 'aria-invalid': true as const, 'aria-describedby': id } : {};
  };

  return <div className="modal-scrim" onMouseDown={(event) => { if (!savingRef.current && !dirty && event.target === event.currentTarget) onClose(); }}>
    <section ref={dialogRef} className="modal schedule-dialog" role="dialog" aria-modal="true" aria-labelledby={ids.heading}
      onKeyDown={(event) => { if (event.key === 'Escape' && !savingRef.current) { event.stopPropagation(); onClose(); } else trapTab(event); }}>
      <form className="schedule-form" onSubmit={(event) => void submit(event)} noValidate>
        <h2 id={ids.heading} className="schedule-header">{schedule ? text('formEditTitle') : text('formNewTitle')}</h2>
        <div className="schedule-body">
        <fieldset className="schedule-field">
          <legend className="schedule-label">{text('fieldKind')}</legend>
          <div className="segmented schedule-segmented" role="radiogroup" aria-label={text('fieldKind')}>
            {SCHEDULE_KINDS.map(([value, label]) => <button key={value} type="button" role="radio" aria-checked={scheduleKind === value} className={scheduleKind === value ? 'active' : undefined}
              onClick={() => { if (scheduleKind !== value) set(taskChangePatch(form, KIND_TASKS[value][0]!)); }}>{text(label)}</button>)}
          </div>
          <p className="schedule-hint">{text(SCHEDULE_KINDS.find(([value]) => value === scheduleKind)![2])}</p>
        </fieldset>

        <div className="schedule-field">
          <label htmlFor={ids.title} className="schedule-label">{text('fieldTitle')}</label>
          <input name="title" autoComplete="off" id={ids.title} ref={titleRef} value={form.title} maxLength={AGENT_SCHEDULE_TITLE_MAX} onChange={(event) => set({ title: event.target.value })} {...invalid('title', errorIds.title)} />
          {err('title', errorIds.title)}
        </div>

        <fieldset className="schedule-field">
          <legend className="schedule-label">{text('fieldTask')}</legend>
          <div className="segmented schedule-segmented" role="radiogroup" aria-label={text('fieldTask')}>
            {TASKS.filter(([value]) => KIND_TASKS[scheduleKind].includes(value)).map(([value, label]) => <button key={value} type="button" role="radio" aria-checked={form.taskType === value} className={form.taskType === value ? 'active' : undefined} onClick={() => set(taskChangePatch(form, value))}>{text(label)}</button>)}
          </div>
          <p className="schedule-hint">{text(TASKS.find(([value]) => value === form.taskType)![2])}</p>
        </fieldset>

        {isNewMessages && <>
          <ScheduleRulesEditor api={api} text={text} draft={form.newMessages} onChange={(newMessages) => set({ newMessages })} errors={ruleErrors} />
          {err('rules', errorIds.rules)}
        </>}
        {isForward && <fieldset className="schedule-field">
          <legend className="schedule-label">{text('forwardEvent')}</legend>
          <label>{text('forwardMatch')}<select aria-label={text('forwardMatch')} value={form.forwardMode} onChange={(event)=>{
            const forwardMode=event.target.value as ScheduleFormState['forwardMode'];
            // A photo text rule always forwards the photo to a LINE chat.
            set({forwardMode,...(forwardMode==='image_text'?{actForward:true,deliveryMode:'line_target' as const}:{})});
          }}>
            <option value="contains">{text('forwardContains')}</option><option value="exact">{text('forwardExact')}</option><option value="sender">{text('forwardSender')}</option><option value="mention">{text('forwardMention')}</option><option value="image_text">{text('forwardImageText')}</option>
          </select></label>
          {(form.forwardMode==='contains'||form.forwardMode==='exact'||form.forwardMode==='image_text') && <label>{text('forwardText')}<textarea aria-label={text('forwardText')} value={form.forwardText} onChange={(event)=>set({forwardText:event.target.value})}/></label>}
          {form.forwardMode==='image_text' && <>
            <label className="schedule-check"><input type="checkbox" checked={form.imageVerify} onChange={(event)=>set({imageVerify:event.target.checked})}/>{text('imageVerify')}</label>
            <p className="schedule-hint">{text('imageTextHint')}</p>
          </>}
          {form.forwardMode==='mention' && <>
            <label className="schedule-check"><input type="checkbox" checked={form.mentionAdmin} onChange={(event)=>set({mentionAdmin:event.target.checked})}/>{text('mentionAdmin')}</label>
            <ScheduleMentionMembers api={api} text={text} members={form.mentionMembers} max={AGENT_SCHEDULE_MENTION_MEMBERS_MAX} onChange={(mentionMembers)=>set({mentionMembers})} error={visible.mention} errorId={errorIds.mention}/>
            <label className="schedule-check"><input type="checkbox" checked={form.mentionAll} onChange={(event)=>set({mentionAll:event.target.checked})}/>{text('mentionAll')}</label>
          </>}
          <ScheduleForwardSender api={api} targets={form.targets} accountId={form.senderAccount} mid={form.senderMid} savedLabel={form.senderLabel} text={text}
            onSelect={(sender)=>set({senderAccount:sender?.accountId??'',senderMid:sender?.mid??'',senderLabel:sender?.label??''})}/>
          <details><summary>{text('forwardAdvancedSender')}</summary>
          <label>{text('forwardSenderAccount')}<select aria-label={text('forwardSenderAccount')} value={form.senderAccount} onChange={(event)=>set({senderAccount:event.target.value})}>
            <option value="">—</option>{[...new Set(form.targets.map((target)=>target.accountId))].map((accountId)=><option key={accountId} value={accountId}>{form.targets.filter((target)=>target.accountId===accountId).map((target)=>target.title||target.chatId).join(' / ')}</option>)}
          </select></label>
          <label>{text('forwardSenderMid')}<input aria-label={text('forwardSenderMid')} value={form.senderMid} onChange={(event)=>set({senderMid:event.target.value})}/></label>
          <label>{text('forwardSenderLabel')}<input aria-label={text('forwardSenderLabel')} value={form.senderLabel} onChange={(event)=>set({senderLabel:event.target.value})}/></label>
          </details>
          <p className="schedule-hint">{text('forwardLiteral')}</p>{form.forwardMode!=='mention' && form.forwardMode!=='image_text' && <p className="schedule-hint">{text('forwardTextOnly')}</p>}{err('rules',errorIds.rules)}
        </fieldset>}

        {form.taskType === 'summary' && <div className="schedule-field">
          <label htmlFor={ids.focus} className="schedule-label">{text('fieldFocus')}</label>
          <input name="focus" autoComplete="off" id={ids.focus} value={form.focus} onChange={(event) => set({ focus: event.target.value })} {...invalid('focus', errorIds.focus)} />
          {err('focus', errorIds.focus)}
        </div>}
        {form.taskType === 'keyword_digest' && <KeywordInput text={text} keywords={form.keywords} onChange={(keywords) => set({ keywords })} error={visible.keywords} errorId={errorIds.keywords} pending={pendingKeyword} onPending={setPendingKeyword} />}

        {isMessage && <div className="schedule-field">
          <label htmlFor={ids.messageText} className="schedule-label">{text('fieldMessageText')}</label>
          <textarea name="message" autoComplete="off" id={ids.messageText} value={form.messageText} onChange={(event) => set({ messageText: event.target.value })} {...invalid('messageText', errorIds.messageText)} />
          <p className="schedule-hint">{text('messageHelp')}</p>
          <p className={messageLength > AGENT_SCHEDULE_MESSAGE_MAX ? 'schedule-hint schedule-error' : 'schedule-hint'} aria-live={messageLength > AGENT_SCHEDULE_MESSAGE_MAX ? 'polite' : undefined}>{text('messageCounter', { arg0: messageLength, arg1: AGENT_SCHEDULE_MESSAGE_MAX })}</p>
          {err('messageText', errorIds.messageText)}
        </div>}

        {!isMessage && <ChatCombobox api={api} text={text} label={text('fieldTargets')} purpose="read" selected={form.targets} max={AGENT_SCHEDULE_MAX_TARGETS} onChange={(targets) => set({ targets })} error={visible.targets} errorId={errorIds.targets} hint={form.taskType === 'custom' ? text('targetsOptionalHint') : isForward ? text('forwardSourcesAllHint') : isNewMessages ? text('newMessagesTargetsHint') : undefined} />}

        {usesLlm && <div className="schedule-field">
          <label htmlFor={ids.prompt} className="schedule-label">{form.taskType === 'custom' ? text('fieldPromptCustom') : text('fieldPromptExtra')}</label>
          <textarea name="prompt" autoComplete="off" id={ids.prompt} value={form.prompt} onChange={(event) => set({ prompt: event.target.value })} {...invalid('prompt', errorIds.prompt)} />
          <p className={promptLength > AGENT_SCHEDULE_PROMPT_MAX ? 'schedule-hint schedule-error' : 'schedule-hint'} aria-live={promptLength > AGENT_SCHEDULE_PROMPT_MAX ? 'polite' : undefined}>{text('promptCounter', { arg0: promptLength, arg1: AGENT_SCHEDULE_PROMPT_MAX })}</p>
          {err('prompt', errorIds.prompt)}
        </div>}

        {!isForward && <fieldset className="schedule-field">
          <legend className="schedule-label">{text('fieldRecurrence')}</legend>
          <div className="schedule-line">
            <div className="segmented schedule-segmented" role="radiogroup" aria-label={text('fieldRecurrence')}>
              {KINDS.map((kind) => <React.Fragment key={kind}>{choose(form.kind === kind, KIND_KEYS[kind], () => set({ kind }))}</React.Fragment>)}
            </div>
            <div className="schedule-inputs">
              {form.kind === 'once' && <>
                <input name="once-date" autoComplete="off" type="date" aria-label={text('fieldDate')} value={onceDate} onChange={(event) => set({ onceAt: `${event.target.value}T${onceTime}` })} {...invalid('recurrence', errorIds.recurrence)} />
                <input name="once-time" autoComplete="off" type="time" aria-label={text('fieldTime')} value={onceTime} onChange={(event) => set({ onceAt: `${onceDate}T${event.target.value}` })} {...invalid('recurrence', errorIds.recurrence)} />
              </>}
              {form.kind === 'weekly' && <div className="schedule-days" role="group" aria-label={text('fieldDays')}>{DAY_KEYS.map((key, day) => <button key={key} type="button" aria-pressed={form.days.includes(day)} className={form.days.includes(day) ? 'active' : undefined}
                onClick={() => set({ days: form.days.includes(day) ? form.days.filter((item) => item !== day) : [...form.days, day].sort((a, b) => a - b) })}>{text(key)}</button>)}</div>}
              {(form.kind === 'daily' || form.kind === 'weekly') && <input name="time" autoComplete="off" type="time" aria-label={text('fieldTime')} value={form.time} onChange={(event) => set({ time: event.target.value })} {...invalid('recurrence', errorIds.recurrence)} />}
              {form.kind === 'interval' && <><input name="every-minutes" autoComplete="off" type="number" className="schedule-number" inputMode="numeric" min={5} aria-label={text('fieldEveryMinutes')} value={form.everyMinutes} onChange={(event) => set({ everyMinutes: event.target.value })} {...invalid('recurrence', errorIds.recurrence)} /><span className="schedule-hint">{text('minutesSuffix')}</span></>}
              {form.kind === 'cron' && <input name="cron" value={form.cron} spellCheck={false} autoComplete="off" aria-label={text('fieldCron')} className="schedule-mono" onChange={(event) => set({ cron: event.target.value })} {...invalid('recurrence', errorIds.recurrence)} />}
            </div>
          </div>
          {err('recurrence', errorIds.recurrence)}
          <p className="schedule-hint" aria-live="polite">{nextLine}{next && form.jitterMinutes > 0 ? text('nextPreviewJitter', { arg0: form.jitterMinutes }) : ''}</p>
          <div className="schedule-settings">
            <label htmlFor={ids.jitter} className="schedule-label">{text('fieldJitter')}</label>
            <select name="jitter-minutes" id={ids.jitter} value={form.jitterMinutes} onChange={(event) => set({ jitterMinutes: Number(event.target.value) })}>
              {Array.from({ length: AGENT_SCHEDULE_JITTER_MAX_MINUTES + 1 }, (_, minutes) => <option key={minutes} value={minutes}>{minutes === 0 ? text('jitterNone') : text('jitterUpTo', { arg0: minutes })}</option>)}
            </select>
          </div>
        </fieldset>}

        {showsWindow && <fieldset className="schedule-field">
          <legend className="schedule-label">{text('fieldWindow')}</legend>
          <div className="schedule-line">
            <div className="segmented schedule-segmented" role="radiogroup" aria-label={text('fieldWindow')}>
              {choose(form.windowMode === 'since_last_run', 'windowSinceLastRun', () => set({ windowMode: 'since_last_run' }))}
              {choose(form.windowMode === 'lookback', 'windowLookback', () => set({ windowMode: 'lookback' }))}
            </div>
            {form.windowMode === 'lookback' && <div className="schedule-inputs"><input name="lookback-minutes" autoComplete="off" type="number" className="schedule-number" inputMode="numeric" min={5} aria-label={text('fieldLookback')} value={form.lookbackMinutes} onChange={(event) => set({ lookbackMinutes: event.target.value })} {...invalid('window', errorIds.window)} /><span className="schedule-hint">{text('minutesSuffix')}</span></div>}
          </div>
          {err('window', errorIds.window)}
        </fieldset>}

        {isForward && <fieldset className="schedule-field">
          <legend className="schedule-label">{text('fieldActions')}</legend>
          {!isImageText && <label className="schedule-check"><input type="checkbox" checked={form.actForward} onChange={(event)=>set({actForward:event.target.checked,...(event.target.checked?{deliveryMode:'line_target' as const}:{})})}/>{text('actionForward')}</label>}
          {(form.actForward || isImageText) && <ChatCombobox api={api} text={text} label={text('fieldDeliveryTarget')} purpose="delivery" selected={form.deliveryTarget ? [form.deliveryTarget] : []} max={1}
            onChange={(targets) => set({ deliveryTarget: targets[0] ? toSendTarget(targets[0]) : null })} error={visible.delivery} errorId={errorIds.delivery} />}
          <label className="schedule-check"><input type="checkbox" checked={form.actNotify} onChange={(event)=>set({actNotify:event.target.checked})}/>{text('actionNotify')}</label>
          {!isImageText && <label className="schedule-check"><input type="checkbox" checked={form.actAgent} onChange={(event)=>{ set({actAgent:event.target.checked}); if(event.target.checked) defaultAgentTarget(); }}/>{text('actionAgent')}</label>}
          {!isImageText && <label className="schedule-check"><input type="checkbox" checked={form.actTodo} onChange={(event)=>set({actTodo:event.target.checked})}/>{text('actionTodo')}</label>}
          {form.actAgent && !isImageText && <>
            <div className="schedule-field">
              <label htmlFor={ids.agentPrompt} className="schedule-label">{text('fieldAgentPrompt')}</label>
              <textarea name="agent-prompt" autoComplete="off" id={ids.agentPrompt} value={form.agentPrompt} onChange={(event) => set({ agentPrompt: event.target.value })} {...invalid('agentPrompt', errorIds.agentPrompt)} />
              <p className={agentPromptLength > AGENT_SCHEDULE_PROMPT_MAX ? 'schedule-hint schedule-error' : 'schedule-hint'} aria-live={agentPromptLength > AGENT_SCHEDULE_PROMPT_MAX ? 'polite' : undefined}>{text('promptCounter', { arg0: agentPromptLength, arg1: AGENT_SCHEDULE_PROMPT_MAX })}</p>
              {err('agentPrompt', errorIds.agentPrompt)}
            </div>
            <ChatCombobox api={api} text={text} label={text('fieldAgentTarget')} purpose="delivery" selected={form.agentTarget ? [form.agentTarget] : []} max={1}
              onChange={(targets) => set({ agentTarget: targets[0] ? toSendTarget(targets[0]) : null })} error={visible.agentTarget} errorId={errorIds.agentTarget} />
          </>}
          {err('actions', errorIds.actions)}
        </fieldset>}

        {!isForward && <fieldset className="schedule-field">
          <legend className="schedule-label">{text('fieldDelivery')}</legend>
          <div className="segmented schedule-segmented" role="radiogroup" aria-label={text('fieldDelivery')}>
            {choose(form.deliveryMode === 'primary_admin', 'deliveryOptionPrimaryAdmin', () => set({ deliveryMode: 'primary_admin' }))}
            {!isProgram && choose(form.deliveryMode === 'record_only', 'deliveryOptionRecordOnly', () => set({ deliveryMode: 'record_only' }))}
            {choose(form.deliveryMode === 'line_target', 'deliveryOptionLine', () => set({ deliveryMode: 'line_target' }))}
          </div>
          {form.deliveryMode === 'line_target' && <ChatCombobox api={api} text={text} label={text('fieldDeliveryTarget')} purpose="delivery" selected={form.deliveryTarget ? [form.deliveryTarget] : []} max={1}
            onChange={(targets) => set({ deliveryTarget: targets[0] ? toSendTarget(targets[0]) : null })} error={visible.delivery} errorId={errorIds.delivery} />}
        </fieldset>}

        {isNewMessages && <NewMessagesPreview api={api} text={text} timezone={form.timezone} formKey={JSON.stringify(form)}
          buildInput={() => buildPreviewInput(form).input ?? null} onInvalid={() => { setPreviewTried(true); setFailTick((tick) => tick + 1); }} />}

        <div className="schedule-settings">
          {(usesLlm || (isForward && (isImageText ? form.imageVerify : form.actAgent))) && <><label htmlFor={ids.provider} className="schedule-label">{text('fieldProvider')}</label>
            <select name="provider" id={ids.provider} value={form.provider} onChange={(event) => set({ provider: event.target.value as AgentProvider })}>{providerOptions.map((provider) => <option key={provider} value={provider}>{providerLabel(provider)}</option>)}</select></>}
          <span className="schedule-label" id={ids.enabled}>{text('fieldEnabled')}</span>
          <button type="button" role="switch" aria-checked={form.enabled} aria-labelledby={ids.enabled} className="schedule-switch" onClick={() => set({ enabled: !form.enabled })}><span className="schedule-switch-thumb" /></button>
        </div>

        {canBeResident(form) && <div className="schedule-field">
          <label className="schedule-check"><input type="checkbox" name="resident" checked={form.resident} onChange={(event) => set({ resident: event.target.checked })} />{text('fieldResident')}</label>
          {form.resident && <div className="schedule-line">
            <label htmlFor={ids.residentHours} className="schedule-label">{text('fieldResidentHours')}</label>
            <div className="schedule-inputs">
              <input name="resident-hours" autoComplete="off" id={ids.residentHours} type="number" className="schedule-number" inputMode="numeric"
                min={AGENT_SCHEDULE_RESIDENT_RESTART_MIN_HOURS} max={AGENT_SCHEDULE_RESIDENT_RESTART_MAX_HOURS} value={form.residentHours}
                onChange={(event) => set({ residentHours: event.target.value })} {...invalid('residentHours', errorIds.residentHours)} />
            </div>
          </div>}
          {err('residentHours', errorIds.residentHours)}
          <p className="schedule-hint">{text('hintResident')}</p>
        </div>}

        {history}
        </div>
        <div role="alert" aria-live="assertive" className="schedule-error schedule-server-error">{serverError}</div>
        <div className="modal-actions schedule-footer">
          {onDelete && schedule && <button type="button" className="schedule-delete schedule-delete-left" aria-label={text('removeSchedule', { arg0: schedule.title })} onClick={(event) => onDelete(event.currentTarget)} disabled={saving}>{text('remove')}</button>}
          <button type="button" onClick={onClose} disabled={saving}>{text('cancel')}</button>
          <button type="submit" className="primary" disabled={saving}>{saving ? text('saving') : text('save')}</button>
        </div>
      </form>
    </section>
  </div>;
}
