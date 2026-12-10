import { AgentScheduleForwardTaskSchema, agentScheduleShapeError, scheduleForwardActions, type AgentProvider, type AgentScheduleForwardTask } from '@line-agent/contracts';
import {
  AGENT_SCHEDULE_DEFAULT_TIMEZONE, AGENT_SCHEDULE_FOCUS_MAX, AGENT_SCHEDULE_JITTER_MAX_MINUTES, AGENT_SCHEDULE_INTERVAL_MAX_MINUTES, AGENT_SCHEDULE_INTERVAL_MIN_MINUTES,
  AGENT_SCHEDULE_KEYWORDS_MAX, AGENT_SCHEDULE_KEYWORD_MAX, AGENT_SCHEDULE_LOOKBACK_MAX_MINUTES, AGENT_SCHEDULE_LOOKBACK_MIN_MINUTES,
  AGENT_SCHEDULE_MAX_TARGETS, AGENT_SCHEDULE_MESSAGE_MAX, AGENT_SCHEDULE_PROMPT_MAX, AGENT_SCHEDULE_TITLE_MAX,
  AGENT_SCHEDULE_RESIDENT_RESTART_DEFAULT_HOURS, AGENT_SCHEDULE_RESIDENT_RESTART_MAX_HOURS, AGENT_SCHEDULE_RESIDENT_RESTART_MIN_HOURS, isValidTimeZone, nextFireAfter, scheduleTargetKey, validateCron,
  type AgentSchedule, type AgentScheduleCreateInput, type AgentSchedulePreviewNewMessagesInput, type AgentScheduleRecurrence, type AgentScheduleNewMessagesTask, type AgentScheduleSendTarget, type AgentScheduleTarget, type AgentScheduleTask, type AgentScheduleWindow,
} from '@line-agent/contracts';
import type { ScheduleCopyKey } from '../desktop-schedule-copy.js';
import {
  buildNewMessagesTask, defaultNewMessagesDraft, draftFromTask, hasLlmRule, type NewMessagesDraft, type RuleErrors,
} from './scheduleRules.js';

export type MentionMember = { accountId: string; mid: string; label: string };
export type RecurrenceKind = AgentScheduleRecurrence['kind'];
export type ScheduleFormState = {
  title: string;
  taskType: AgentScheduleTask['type'];
  focus: string;
  /** Text of a system message task (task type 'message'). */
  messageText: string;
  forwardMode:'contains'|'exact'|'sender'|'mention'|'image_text';
  forwardText:string;
  /** Photo text mode: an unclear photo goes to the Agent, which gets the delivery chat as its output chat. */
  imageVerify:boolean;
  senderAccount:string;
  senderMid:string;
  senderLabel:string;
  /** Mention mode: the Primary Admin, the chosen members (at most 20) and everyone (@all). */
  mentionAdmin:boolean;
  mentionMembers:MentionMember[];
  mentionAll:boolean;
  /** Actions after a match: forward to a chat, desktop notification, hand to an Agent job, add a todo. */
  actForward:boolean;
  actNotify:boolean;
  actAgent:boolean;
  actTodo:boolean;
  agentPrompt:string;
  agentTarget:AgentScheduleSendTarget | null;
  keywords: string[];
  /** Draft of a new_messages task (message filter, rules, parameters). */
  newMessages: NewMessagesDraft;
  targets: AgentScheduleTarget[];
  prompt: string;
  kind: RecurrenceKind;
  /** Wall-clock `YYYY-MM-DDTHH:mm` in `timezone`. */
  onceAt: string;
  time: string;
  days: number[];
  everyMinutes: string;
  anchorAt: string;
  cron: string;
  windowMode: AgentScheduleWindow['mode'];
  lookbackMinutes: string;
  deliveryMode: 'primary_admin' | 'record_only' | 'line_target';
  deliveryTarget: AgentScheduleSendTarget | null;
  provider: AgentProvider;
  timezone: string;
  /** Random start delay of 0..5 minutes after the nominal time. */
  jitterMinutes: number;
  /** Resident process option of an Agent schedule (Claude and AGY only). */
  resident: boolean;
  /** Process age in hours at which the next run starts a new process (text of the number field). */
  residentHours: string;
  /** True when the stored schedule that the form edits is resident. */
  residentStored: boolean;
  enabled: boolean;
};
export type FormError = { key: ScheduleCopyKey; values?: Record<string, unknown> };
export type FormErrors = Partial<Record<'title' | 'mention' | 'actions' | 'agentPrompt' | 'agentTarget' | 'rules' | 'prompt' | 'messageText' | 'targets' | 'keywords' | 'focus' | 'recurrence' | 'window' | 'delivery' | 'timezone' | 'residentHours', FormError>>;

/**
 * True for the schedules that can be resident: the Claude or AGY provider, a recurrence that is not `once`, and an Agent task
 * or a new_messages task with a rule that says llm.
 */
export const canBeResident = (form: Pick<ScheduleFormState, 'taskType' | 'provider' | 'kind' | 'newMessages'>): boolean =>
  (form.taskType === 'custom' || form.taskType === 'summary' || form.taskType === 'keyword_digest' || (form.taskType === 'new_messages' && hasLlmRule(form.newMessages)))
  && (form.provider === 'claude' || form.provider === 'agy') && form.kind !== 'once';

const dateTimeParts = (instant: Date, timezone: string) => {
  const out: Record<string, string> = {};
  for (const part of new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(instant)) {
    if (part.type !== 'literal') out[part.type] = part.value;
  }
  return { year: out.year!, month: out.month!, day: out.day!, hour: String(Number(out.hour) % 24).padStart(2, '0'), minute: out.minute!, second: out.second! };
};

/** Wall-clock `YYYY-MM-DDTHH:mm` of an instant in `timezone`. */
export function isoToWall(iso: string | Date, timezone: string): string {
  const p = dateTimeParts(typeof iso === 'string' ? new Date(iso) : iso, timezone);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** Instant (ISO) of a wall-clock `YYYY-MM-DDTHH:mm` in `timezone`, or null when malformed. */
export function wallToIso(wall: string, timezone: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(wall);
  if (!match || !isValidTimeZone(timezone)) return null;
  const [, y, mo, d, h, mi] = match.map(Number) as [number, number, number, number, number, number];
  const wallMs = Date.UTC(y, mo - 1, d, h, mi);
  const offsetAt = (ms: number) => {
    const p = dateTimeParts(new Date(ms), timezone);
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - Math.floor(ms / 1000) * 1000;
  };
  let guess = wallMs - offsetAt(wallMs);
  guess = wallMs - offsetAt(guess);
  const date = new Date(guess);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Display text `YYYY-MM-DD HH:mm` of an instant in `timezone`. */
export const wallDisplay = (iso: string, timezone: string): string => isoToWall(iso, timezone).replace('T', ' ');

/** `MM/DD HH:mm` of an instant in `timezone`; `YYYY/MM/DD HH:mm` when it is not in the current year. */
export function shortWall(iso: string, timezone: string, now: Date = new Date()): string {
  const wall = wallDisplay(iso, timezone);
  const display = wall.slice(0, 4) === wallDisplay(now.toISOString(), timezone).slice(0, 4) ? wall.slice(5) : wall;
  return display.replace(/-/g, '/');
}

export function defaultFormState(provider: AgentProvider, now = new Date()): ScheduleFormState {
  const timezone = AGENT_SCHEDULE_DEFAULT_TIMEZONE;
  const nextHour = new Date(Math.ceil((now.getTime() + 60_000) / 3_600_000) * 3_600_000);
  return {
    title: '', taskType: 'custom', focus: '', messageText: '', forwardMode:'contains',forwardText:'',imageVerify:true,senderAccount:'',senderMid:'',senderLabel:'',
    mentionAdmin: false, mentionMembers: [], mentionAll: false, actForward: true, actNotify: false, actAgent: false, actTodo: false, agentPrompt: '', agentTarget: null,
    keywords: [], newMessages: defaultNewMessagesDraft(), targets: [], prompt: '',
    kind: 'daily', onceAt: isoToWall(nextHour, timezone), time: '09:00', days: [1, 2, 3, 4, 5], everyMinutes: '60',
    anchorAt: isoToWall(now, timezone), cron: '0 9 * * 1-5', windowMode: 'since_last_run', lookbackMinutes: '1440',
    deliveryMode: 'primary_admin', deliveryTarget: null, provider, timezone, jitterMinutes: AGENT_SCHEDULE_JITTER_MAX_MINUTES,
    resident: false, residentHours: String(AGENT_SCHEDULE_RESIDENT_RESTART_DEFAULT_HOURS), residentStored: false, enabled: true,
  };
}

/** The accounts of the snapshot, with the role that each one holds now. */
export type ScheduleAccountRoles = ReadonlyArray<{ accountId: string; productRole?: 'AGENT' | 'PRIMARY_ADMIN' | null | undefined }>;

/**
 * The live account id of a stored account reference. role:AGENT and role:PRIMARY_ADMIN give the account that holds the role now;
 * any other value is the id of an account with no role and stays. A role with no holder stays as the reference.
 */
export function liveAccountIdOf(accountRef: string, accounts: ScheduleAccountRoles): string {
  const role = accountRef === 'role:AGENT' ? 'AGENT' : accountRef === 'role:PRIMARY_ADMIN' ? 'PRIMARY_ADMIN' : null;
  return role ? accounts.find((account) => account.productRole === role)?.accountId ?? accountRef : accountRef;
}

/** A schedule whose stored account references are live account ids, so the form compares them with the live chat lists. */
function scheduleWithLiveAccounts(schedule: AgentSchedule, accounts: ScheduleAccountRoles): AgentSchedule {
  if (accounts.length === 0) return schedule;
  const live = <T extends { accountId: string }>(item: T): T => ({ ...item, accountId: liveAccountIdOf(item.accountId, accounts) });
  let task = schedule.task;
  if (task.type === 'message_forward') {
    task = { ...task, ...(task.sender ? { sender: live(task.sender) } : {}),
      ...(task.match.mode === 'mention' ? { match: { ...task.match, members: task.match.members.map(live) } } : {}),
      ...(task.actions?.agent ? { actions: { ...task.actions, agent: { ...task.actions.agent, target: live(task.actions.agent.target) } } } : {}) };
  }
  return { ...schedule, task, targets: schedule.targets.map(live),
    delivery: schedule.delivery.mode === 'line_target' ? { ...schedule.delivery, target: live(schedule.delivery.target) } : schedule.delivery };
}

export function formStateFromSchedule(stored: AgentSchedule, accounts: ScheduleAccountRoles = []): ScheduleFormState {
  const schedule = scheduleWithLiveAccounts(stored, accounts);
  const base = defaultFormState(schedule.provider);
  const next: ScheduleFormState = {
    ...base, title: schedule.title, prompt: schedule.prompt, provider: schedule.provider, timezone: schedule.timezone,
    targets: schedule.targets.map((target) => ({ ...target })), taskType: schedule.task.type, enabled: schedule.enabled, jitterMinutes: schedule.jitterMinutes,
    resident: schedule.resident, residentStored: schedule.resident, residentHours: String(schedule.residentRestartHours ?? AGENT_SCHEDULE_RESIDENT_RESTART_DEFAULT_HOURS),
    kind: schedule.recurrence.kind,
    windowMode: schedule.window.mode, lookbackMinutes: schedule.window.mode === 'lookback' ? String(schedule.window.minutes) : base.lookbackMinutes,
    deliveryMode: schedule.delivery.mode, deliveryTarget: schedule.delivery.mode === 'line_target' ? { ...schedule.delivery.target } : null,
  };
  if (schedule.task.type === 'summary') next.focus = schedule.task.focus ?? '';
  if (schedule.task.type === 'message') next.messageText = schedule.task.text;
  if(schedule.task.type==='message_forward') {
    next.forwardMode=schedule.task.match.mode;
    next.forwardText=schedule.task.match.mode==='contains'||schedule.task.match.mode==='image_text'?schedule.task.match.keywords.join('\n'):schedule.task.match.mode==='exact'?schedule.task.match.text:'';
    if(schedule.task.match.mode==='image_text') next.imageVerify=schedule.task.match.verifyUnclear;
    next.senderAccount=schedule.task.sender?.accountId??'';next.senderMid=schedule.task.sender?.mid??'';next.senderLabel=schedule.task.sender?.label??'';
    if(schedule.task.match.mode==='mention') {
      next.mentionAdmin=schedule.task.match.admin;next.mentionAll=schedule.task.match.all;
      next.mentionMembers=schedule.task.match.members.map((member)=>({accountId:member.accountId,mid:member.mid,label:member.label}));
    }
    // A rule without `actions` only forwards.
    const actions=scheduleForwardActions(schedule.task);
    next.actForward=actions.forward;next.actNotify=actions.notify;next.actAgent=actions.agent!==null;next.actTodo=actions.todo;
    next.agentPrompt=actions.agent?.prompt??'';next.agentTarget=actions.agent ? {...actions.agent.target} : null;
  }
  if (schedule.task.type === 'keyword_digest') next.keywords = [...schedule.task.keywords];
  if (schedule.task.type === 'new_messages') next.newMessages = draftFromTask(schedule.task, schedule.targets);
  const recurrence = schedule.recurrence;
  if (recurrence.kind === 'once') next.onceAt = isoToWall(recurrence.at, schedule.timezone);
  else if (recurrence.kind === 'daily') next.time = recurrence.time;
  else if (recurrence.kind === 'weekly') { next.time = recurrence.time; next.days = [...recurrence.days].sort((a, b) => a - b); }
  else if (recurrence.kind === 'interval') { next.everyMinutes = String(recurrence.everyMinutes); next.anchorAt = isoToWall(recurrence.anchorAt, schedule.timezone); }
  else if(recurrence.kind==='cron') next.cron = recurrence.expression;
  return next;
}

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Recurrence of the form, or a field error. Mirrors AgentScheduleRecurrenceSchema. */
export function recurrenceFromForm(form: ScheduleFormState): { recurrence: AgentScheduleRecurrence } | { error: FormError } {
  if (!isValidTimeZone(form.timezone)) return { error: { key: 'errTimezone' } };
  switch (form.kind) {
    case 'message': return {recurrence:{kind:'message'}};
    case 'once': {
      const at = wallToIso(form.onceAt, form.timezone);
      return at ? { recurrence: { kind: 'once', at } } : { error: { key: 'errDateTime' } };
    }
    case 'daily':
      return TIME_PATTERN.test(form.time) ? { recurrence: { kind: 'daily', time: form.time } } : { error: { key: 'errTime' } };
    case 'weekly':
      if (!TIME_PATTERN.test(form.time)) return { error: { key: 'errTime' } };
      if (form.days.length === 0) return { error: { key: 'errDays' } };
      return { recurrence: { kind: 'weekly', days: [...new Set(form.days)].sort((a, b) => a - b), time: form.time } };
    case 'interval': {
      const everyMinutes = Number(form.everyMinutes);
      if (!/^\d+$/.test(form.everyMinutes.trim()) || everyMinutes < AGENT_SCHEDULE_INTERVAL_MIN_MINUTES || everyMinutes > AGENT_SCHEDULE_INTERVAL_MAX_MINUTES) {
        return { error: { key: 'errMinutes', values: { arg0: AGENT_SCHEDULE_INTERVAL_MIN_MINUTES, arg1: AGENT_SCHEDULE_INTERVAL_MAX_MINUTES } } };
      }
      const anchorAt = wallToIso(form.anchorAt, form.timezone);
      return anchorAt ? { recurrence: { kind: 'interval', everyMinutes, anchorAt } } : { error: { key: 'errAnchor' } };
    }
    case 'cron': {
      const expression = form.cron.trim();
      const result = validateCron(expression);
      return result.valid ? { recurrence: { kind: 'cron', expression } } : { error: { key: 'errCron', values: { arg0: result.reason } } };
    }
  }
}

/** Window of the form, or a field error. */
function windowFromForm(form: ScheduleFormState): { window: AgentScheduleWindow } | { error: FormError } {
  if (form.windowMode !== 'lookback') return { window: { mode: 'since_last_run' } };
  const minutes = Number(form.lookbackMinutes);
  if (!/^\d+$/.test(form.lookbackMinutes.trim()) || minutes < AGENT_SCHEDULE_LOOKBACK_MIN_MINUTES || minutes > AGENT_SCHEDULE_LOOKBACK_MAX_MINUTES) {
    return { error: { key: 'errMinutes', values: { arg0: AGENT_SCHEDULE_LOOKBACK_MIN_MINUTES, arg1: AGENT_SCHEDULE_LOOKBACK_MAX_MINUTES } } };
  }
  return { window: { mode: 'lookback', minutes } };
}

/** A system message and a new_messages task are program tasks: both are always delivered to LINE. */
export const isProgramTask = (taskType: AgentScheduleTask['type']): boolean => taskType === 'message' || taskType === 'new_messages' || taskType==='message_forward';

/** True when a run of the form can start an Agent that needs a prompt and a provider: every Agent task, and new_messages with a rule that says llm. */
export const formUsesLlm = (form: ScheduleFormState): boolean => form.taskType === 'new_messages' ? hasLlmRule(form.newMessages) : !['message','message_forward'].includes(form.taskType);

/** Fields to change when the user picks a task: a program task cannot be record_only. */
export function taskChangePatch(form: ScheduleFormState, taskType: AgentScheduleTask['type']): Partial<ScheduleFormState> {
  if(taskType==='message_forward') return {taskType,kind:'message',deliveryMode:'line_target',jitterMinutes:0};
  if(form.kind==='message') return {taskType,kind:'daily'};
  return { taskType, ...(isProgramTask(taskType) && form.deliveryMode === 'record_only' ? { deliveryMode: 'primary_admin' as const } : {}) };
}

export type BuildErrors = { errors: FormErrors; ruleErrors?: RuleErrors };

/** Create input of the form, or per-field errors. Mirrors AgentScheduleCreateInputSchema and its cross-field rules. */
export function buildScheduleInput(form: ScheduleFormState): { input: AgentScheduleCreateInput; errors?: undefined; ruleErrors?: undefined } | ({ input?: undefined } & BuildErrors) {
  const errors: FormErrors = {};
  let ruleErrors: RuleErrors | undefined;
  const title = form.title.trim();
  if (!title) errors.title = { key: 'errTitleRequired' };
  else if (title.length > AGENT_SCHEDULE_TITLE_MAX) errors.title = { key: 'errTitleTooLong' };
  const isMessage = form.taskType === 'message';
  const isForward=form.taskType==='message_forward';
  const isNewMessages = form.taskType === 'new_messages';
  // A system message uses only its text: no prompt, no chats to read, no time range, and always goes to LINE.
  // A new_messages task uses a prompt only when a rule hands a chat to the LLM.
  const prompt = isMessage || isForward || (isNewMessages && !hasLlmRule(form.newMessages)) ? '' : form.prompt.trim();
  const messageText = form.messageText.trim();
  if (isMessage) {
    if (!messageText) errors.messageText = { key: 'errMessageRequired' };
    else if (messageText.length > AGENT_SCHEDULE_MESSAGE_MAX) errors.messageText = { key: 'errMessageTooLong' };
  } else if (prompt.length > AGENT_SCHEDULE_PROMPT_MAX) errors.prompt = { key: 'errPromptTooLong' };
  else if (form.taskType === 'custom' && !prompt) errors.prompt = { key: 'errPromptRequired' };
  if (!isProgramTask(form.taskType) && form.taskType !== 'custom' && form.targets.length === 0) errors.targets = { key: 'errTargetsRequired' };
  const focus = form.focus.trim();
  if (form.taskType === 'summary' && focus.length > AGENT_SCHEDULE_FOCUS_MAX) errors.focus = { key: 'errFocusTooLong' };
  if (form.taskType === 'keyword_digest' && form.keywords.length === 0) errors.keywords = { key: 'errKeywordsRequired' };
  let newMessagesTask: AgentScheduleNewMessagesTask | undefined;
  let forwardTask:AgentScheduleForwardTask|undefined;
  if(isForward) {
    // Photo text mode: the photo is always forwarded, and the Agent (when it checks unclear photos) writes to the delivery chat.
    const isImage=form.forwardMode==='image_text';
    const forwardOn=isImage||form.actForward;
    const agentOn=isImage?form.imageVerify:form.actAgent;
    const agentTarget=isImage?form.deliveryTarget:form.agentTarget;
    const agentPrompt=isImage?'':form.agentPrompt.trim();
    // An empty list of source chats means all readable chats. A rule that does not forward is record-only.
    const forwardDelivery:AgentScheduleCreateInput['delivery']=forwardOn&&form.deliveryTarget ? {mode:'line_target',target:form.deliveryTarget} : {mode:'record_only'};
    if(form.forwardMode==='mention'&&!form.mentionAdmin&&!form.mentionAll&&form.mentionMembers.length===0) errors.mention={key:'mentionNone'};
    // A photo text rule decides its match later by OCR, so it cannot add todos.
    const todoOn=!isImage&&form.actTodo;
    if(!forwardOn&&!form.actNotify&&!agentOn&&!todoOn) errors.actions={key:'errActionNone'};
    if(agentOn&&agentPrompt.length>AGENT_SCHEDULE_PROMPT_MAX) errors.agentPrompt={key:'errPromptTooLong'};
    if(agentOn&&!agentTarget&&!isImage) errors.agentTarget={key:'errDeliveryTarget'};
    if(forwardOn&&(!form.deliveryTarget||form.deliveryTarget.chatType==='room')) errors.delivery={key:'forwardInvalid'};
    if(!errors.mention&&!errors.actions&&!errors.agentPrompt&&!errors.agentTarget) {
      // Mention and photo text rules always store their actions; the other modes store them only when they differ from the old forward-only default.
      const storeActions=form.forwardMode==='mention'||isImage||form.actNotify||form.actAgent||todoOn||!form.actForward;
      const parsed=AgentScheduleForwardTaskSchema.safeParse({type:'message_forward',match:form.forwardMode==='contains'
        ?{mode:'contains',keywords:form.forwardText.split('\n').filter((s)=>s.trim().length>0)}:form.forwardMode==='exact'?{mode:'exact',text:form.forwardText}
        :isImage?{mode:'image_text',keywords:form.forwardText.split('\n').filter((s)=>s.trim().length>0),verifyUnclear:form.imageVerify}
        :form.forwardMode==='mention'?{mode:'mention',admin:form.mentionAdmin,members:form.mentionMembers.map(({accountId,mid,label})=>({accountId,mid,label})),all:form.mentionAll}:{mode:'sender'},
        ...(form.senderMid.trim()||form.senderAccount.trim()?{sender:{accountId:form.senderAccount.trim(),mid:form.senderMid.trim(),label:form.senderLabel}}:{}),
        ...(storeActions?{actions:{forward:forwardOn,notify:form.actNotify,agent:agentOn&&agentTarget?{prompt:agentPrompt,target:{accountId:agentTarget.accountId,chatType:agentTarget.chatType,chatId:agentTarget.chatId,title:agentTarget.title}}:null,todo:todoOn}}:{})});
      if(parsed.success) forwardTask=parsed.data; else errors.rules={key:'forwardInvalid'};
      if(forwardTask&&!errors.delivery&&agentScheduleShapeError({prompt:'',targets:form.targets,task:forwardTask,recurrence:{kind:'message'},delivery:forwardDelivery})) errors.rules={key:'forwardInvalid'};
    }
  }
  if (isNewMessages) {
    const built = buildNewMessagesTask(form.newMessages);
    if (built.task) newMessagesTask = built.task;
    else { ruleErrors = built.errors; errors.rules = built.errors.general ?? { key: 'errRulesInvalid' }; }
  }
  if (!isValidTimeZone(form.timezone)) errors.timezone = { key: 'errTimezone' };
  const recurrence = recurrenceFromForm(form);
  if ('error' in recurrence && !errors.timezone) errors.recurrence = recurrence.error;
  let window: AgentScheduleWindow = { mode: 'since_last_run' };
  if (!isMessage && !isForward) {
    const result = windowFromForm(form);
    if ('error' in result) errors.window = result.error; else window = result.window;
  }
  if (!isForward && form.deliveryMode === 'line_target' && !form.deliveryTarget) errors.delivery = { key: 'errDeliveryTarget' };
  // The resident option counts only for a schedule that can start an Agent (Agent task, or new_messages with an llm rule) with the Claude or AGY provider; any other form sends resident = false (it clears a stored one).
  const residentOn = form.resident && canBeResident(form);
  const residentHours = Number(form.residentHours.trim());
  if (residentOn && (!/^\d+$/.test(form.residentHours.trim()) || residentHours < AGENT_SCHEDULE_RESIDENT_RESTART_MIN_HOURS || residentHours > AGENT_SCHEDULE_RESIDENT_RESTART_MAX_HOURS)) {
    errors.residentHours = { key: 'errMinutes', values: { arg0: AGENT_SCHEDULE_RESIDENT_RESTART_MIN_HOURS, arg1: AGENT_SCHEDULE_RESIDENT_RESTART_MAX_HOURS } };
  }
  if (Object.keys(errors).length > 0 || 'error' in recurrence) return { errors, ...(ruleErrors ? { ruleErrors } : {}) };
  const task: AgentScheduleTask = forwardTask ?? newMessagesTask ?? (form.taskType === 'custom' ? { type: 'custom' }
    : isMessage ? { type: 'message', text: messageText }
    : form.taskType === 'summary' ? (focus ? { type: 'summary', focus } : { type: 'summary' })
      : { type: 'keyword_digest', keywords: form.keywords });
  return {
    input: {
      title, prompt, provider: form.provider, recurrence: recurrence.recurrence, timezone: form.timezone, targets: isMessage ? [] : form.targets,
      task, window,
      delivery: isForward ? ((form.actForward || form.forwardMode === 'image_text') && form.deliveryTarget ? { mode: 'line_target', target: form.deliveryTarget } : { mode: 'record_only' })
        : form.deliveryMode === 'line_target' && form.deliveryTarget ? { mode: 'line_target', target: form.deliveryTarget }
        : form.deliveryMode === 'record_only' && !isProgramTask(form.taskType) ? { mode: 'record_only' } : { mode: 'primary_admin' },
      jitterMinutes: isForward?0:Math.max(0, Math.min(AGENT_SCHEDULE_JITTER_MAX_MINUTES, Math.floor(form.jitterMinutes))),
      // A form that was resident when it opened and is not resident now sends resident = false, so the update clears the stored option.
      ...(residentOn ? { resident: true, residentRestartHours: residentHours } : form.residentStored ? { resident: false } : {}),
      enabled: form.enabled,
    },
  };
}

/**
 * Input of the new_messages preview: the task, targets and window of the form, and the recurrence and delivery only when they are valid.
 * The title, prompt and provider are not part of it. A preview never saves the form.
 */
export function buildPreviewInput(form: ScheduleFormState): { input: AgentSchedulePreviewNewMessagesInput; errors?: undefined; ruleErrors?: undefined } | ({ input?: undefined } & BuildErrors) {
  const errors: FormErrors = {};
  const built = buildNewMessagesTask(form.newMessages);
  if (!built.task) errors.rules = built.errors.general ?? { key: 'errRulesInvalid' };
  const window = windowFromForm(form);
  if ('error' in window) errors.window = window.error;
  if (!built.task || 'error' in window) return { errors, ...(built.task ? {} : { ruleErrors: built.errors }) };
  const recurrence = recurrenceFromForm(form);
  const delivery: AgentSchedulePreviewNewMessagesInput['delivery'] = form.deliveryMode === 'line_target' ? (form.deliveryTarget ? { mode: 'line_target', target: form.deliveryTarget } : undefined)
    : form.deliveryMode === 'primary_admin' ? { mode: 'primary_admin' } : undefined;
  return {
    input: {
      task: built.task, targets: form.targets, window: window.window,
      ...('recurrence' in recurrence ? { recurrence: recurrence.recurrence } : {}),
      ...(delivery ? { delivery } : {}),
    },
  };
}

/** Next fire time of the form's recurrence (strictly after now), or null. */
export function previewNextFire(form: ScheduleFormState, now = new Date()): Date | null {
  const recurrence = recurrenceFromForm(form);
  return 'recurrence' in recurrence ? nextFireAfter(recurrence.recurrence, form.timezone, now) : null;
}

export const targetKeyOf = scheduleTargetKey;
export { AGENT_SCHEDULE_RESIDENT_RESTART_MAX_HOURS, AGENT_SCHEDULE_RESIDENT_RESTART_MIN_HOURS };
export { AGENT_SCHEDULE_JITTER_MAX_MINUTES, AGENT_SCHEDULE_KEYWORDS_MAX, AGENT_SCHEDULE_KEYWORD_MAX, AGENT_SCHEDULE_MAX_TARGETS, AGENT_SCHEDULE_MESSAGE_MAX, AGENT_SCHEDULE_PROMPT_MAX, AGENT_SCHEDULE_TITLE_MAX };
