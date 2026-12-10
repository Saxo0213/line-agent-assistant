import { z } from 'zod';
import { AgentProviderSchema, type AgentProvider } from './agent.js';
import { ChatTypeSchema } from './account.js';

/** Scheduled Agent triggers (docs/architecture/agent-schedules.md). Time math is in-house: no cron dependency. */
export const AGENT_SCHEDULE_TITLE_MAX = 80;
export const AGENT_SCHEDULE_PROMPT_MAX = 4_000;
export const AGENT_SCHEDULE_MAX_ENABLED = 50;
export const AGENT_SCHEDULE_DEFAULT_TIMEZONE = 'Asia/Taipei';
export const AGENT_SCHEDULE_INTERVAL_MIN_MINUTES = 5;
export const AGENT_SCHEDULE_INTERVAL_MAX_MINUTES = 10_080;
export const AGENT_SCHEDULE_RUNS_MAX_LIMIT = 50;
/** A run may start a random 0..N minutes after its nominal time (never before it). */
export const AGENT_SCHEDULE_JITTER_MAX_MINUTES = 5;
/** Most enabled schedules that keep a resident provider process. */
export const AGENT_SCHEDULE_MAX_RESIDENT = 5;
/** A resident schedule starts a new process when the process age reaches this many hours (1..168, default 24). */
export const AGENT_SCHEDULE_RESIDENT_RESTART_MIN_HOURS = 1;
export const AGENT_SCHEDULE_RESIDENT_RESTART_MAX_HOURS = 168;
export const AGENT_SCHEDULE_RESIDENT_RESTART_DEFAULT_HOURS = 24;
/** Prefix of the job `source_request_id` created by a schedule: `schedule:<scheduleId>:<scheduledFor ISO>`. */
export const AGENT_SCHEDULE_REQUEST_PREFIX = 'schedule:';
/** Prefix of a scheduled job's prompt. */
export const AGENT_SCHEDULE_PROMPT_PREFIX = '[排程] ';

const TimestampSchema = z.iso.datetime({ offset: true });
const TimeOfDaySchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time must be HH:mm');

export type CronFieldSet = { values: ReadonlySet<number>; star: boolean };
export type ParsedCron = { minute: CronFieldSet; hour: CronFieldSet; dayOfMonth: CronFieldSet; month: CronFieldSet; dayOfWeek: CronFieldSet };
export type CronValidation = { valid: true; cron: ParsedCron } | { valid: false; reason: string };

function parseCronField(text: string, min: number, max: number, label: string, mapValue?: (n: number) => number): CronFieldSet | string {
  const values = new Set<number>();
  let star = false;
  for (const part of text.split(',')) {
    if (part.length === 0) return `${label}: empty list item`;
    const [rangePart, stepPart, extra] = part.split('/');
    if (extra !== undefined) return `${label}: invalid step`;
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) return `${label}: invalid step`;
      step = Number(stepPart);
      if (step < 1) return `${label}: step must be >= 1`;
    }
    let from: number;
    let to: number;
    if (rangePart === '*') {
      from = min; to = max;
      star = true;
    } else if (rangePart !== undefined && /^\d+-\d+$/.test(rangePart)) {
      [from, to] = rangePart.split('-').map(Number) as [number, number];
      if (from > to) return `${label}: range start is after end`;
    } else if (rangePart !== undefined && /^\d+$/.test(rangePart)) {
      from = Number(rangePart);
      to = stepPart === undefined ? from : max;
    } else return `${label}: invalid value "${part}"`;
    if (from < min || to > max) return `${label}: value out of range ${min}-${max}`;
    for (let n = from; n <= to; n += step) values.add(mapValue ? mapValue(n) : n);
  }
  return { values, star };
}

/** Validates and parses a 5-field cron expression: minute hour day-of-month month day-of-week. */
export function validateCron(expression: string): CronValidation {
  if (typeof expression !== 'string' || expression.length > 256) return { valid: false, reason: 'Cron expression is too long' };
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5 || fields[0] === '') return { valid: false, reason: 'Cron needs exactly 5 fields' };
  const specs: Array<[number, number, string, ((n: number) => number)?]> = [
    [0, 59, 'minute'], [0, 23, 'hour'], [1, 31, 'day-of-month'], [1, 12, 'month'], [0, 7, 'day-of-week', (n) => n === 7 ? 0 : n],
  ];
  const parsed: CronFieldSet[] = [];
  for (let i = 0; i < 5; i++) {
    const [min, max, label, map] = specs[i]!;
    const result = parseCronField(fields[i]!, min, max, label, map);
    if (typeof result === 'string') return { valid: false, reason: result };
    parsed.push(result);
  }
  return { valid: true, cron: { minute: parsed[0]!, hour: parsed[1]!, dayOfMonth: parsed[2]!, month: parsed[3]!, dayOfWeek: parsed[4]! } };
}

export function isValidTimeZone(timezone: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }); return timezone.length > 0 && timezone.length <= 64; } catch { return false; }
}

export const AgentScheduleTimezoneSchema = z.string().min(1).max(64).refine(isValidTimeZone, 'Invalid IANA timezone');

export const AgentScheduleRecurrenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('message') }),
  z.strictObject({ kind: z.literal('once'), at: TimestampSchema }),
  z.strictObject({ kind: z.literal('daily'), time: TimeOfDaySchema }),
  z.strictObject({
    kind: z.literal('weekly'),
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7).refine((days) => new Set(days).size === days.length, 'Days must be unique'),
    time: TimeOfDaySchema,
  }),
  z.strictObject({
    kind: z.literal('interval'),
    everyMinutes: z.number().int().min(AGENT_SCHEDULE_INTERVAL_MIN_MINUTES).max(AGENT_SCHEDULE_INTERVAL_MAX_MINUTES),
    anchorAt: TimestampSchema,
  }),
  z.strictObject({
    kind: z.literal('cron'),
    expression: z.string().min(1).max(256).superRefine((value, ctx) => {
      const result = validateCron(value);
      if (!result.valid) ctx.addIssue({ code: 'custom', message: result.reason });
    }),
  }),
]);
export type AgentScheduleRecurrence = z.infer<typeof AgentScheduleRecurrenceSchema>;

/**
 * Agent runs end as submitted / failed / missed / skipped_overlap. System message runs (no Agent job) end as sent / send_failed /
 * send_unknown; `send_unknown` is never retried. A new_messages run that finds nothing to list ends as no_messages.
 */
export const AgentScheduleRunOutcomeSchema = z.enum(['submitting', 'submitted', 'missed', 'skipped_overlap', 'failed', 'sent', 'send_failed', 'send_unknown', 'no_messages', 'notified']);
export type AgentScheduleRunOutcome = z.infer<typeof AgentScheduleRunOutcomeSchema>;

export const AGENT_SCHEDULE_MAX_TARGETS = 20;
export const AGENT_SCHEDULE_FOCUS_MAX = 500;
export const AGENT_SCHEDULE_KEYWORD_MAX = 50;
export const AGENT_SCHEDULE_KEYWORDS_MAX = 20;
export const AGENT_SCHEDULE_LOOKBACK_MIN_MINUTES = 5;
export const AGENT_SCHEDULE_LOOKBACK_MAX_MINUTES = 10_080;
/** A window is never longer than this, whatever the mode. */
export const AGENT_SCHEDULE_WINDOW_CAP_MS = 7 * 24 * 3_600_000;

/** A conversation the schedule reads: any chat type the Agent can read through list_targets. `title` is a display snapshot refreshed by Main on save. */
export const AgentScheduleReadTargetSchema = z.strictObject({
  accountId: z.string().min(1).max(256),
  chatType: ChatTypeSchema,
  chatId: z.string().min(1).max(256),
  title: z.string().max(200).default(''),
});
export type AgentScheduleReadTarget = z.infer<typeof AgentScheduleReadTargetSchema>;
/** A conversation the schedule sends to: the Agent account's direct, group, room or community chats (list_send_targets). */
export const AgentScheduleSendTargetSchema = z.strictObject({
  accountId: z.string().min(1).max(256),
  chatType: z.enum(['direct', 'group', 'room', 'community']),
  chatId: z.string().min(1).max(256),
  title: z.string().max(200).default(''),
});
export type AgentScheduleSendTarget = z.infer<typeof AgentScheduleSendTargetSchema>;
/** Stored shape of a read target; kept as the general name used by lists, resolvers and the form. */
export const AgentScheduleTargetSchema = AgentScheduleReadTargetSchema;
export type AgentScheduleTarget = AgentScheduleReadTarget;
export const scheduleTargetKey = (target: Pick<AgentScheduleTarget, 'accountId' | 'chatType' | 'chatId'>): string =>
  JSON.stringify([target.accountId, target.chatType, target.chatId]);

/** A selectable chat in the schedule pickers; `role` marks the administrator's direct chat with the Agent account. */
export const AgentScheduleTargetOptionSchema = AgentScheduleReadTargetSchema.extend({ role: z.literal('primary_admin').optional() });
export type AgentScheduleTargetOption = z.infer<typeof AgentScheduleTargetOptionSchema>;

export const AGENT_SCHEDULE_MESSAGE_MAX = 5_000;
/** Replaced at fire time, in Asia/Taipei, by the system message sender. */
export const AGENT_SCHEDULE_MESSAGE_PLACEHOLDERS = ['{{date}}', '{{time}}', '{{weekday}}'] as const;
const WEEKDAY_LABELS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'] as const;
const taipeiParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Taipei', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short',
});
/** Fills {{date}} (YYYY-MM-DD), {{time}} (HH:mm) and {{weekday}} (星期一…星期日) of a system message for `at`, in Asia/Taipei. */
export function resolveScheduleMessagePlaceholders(text: string, at: Date): string {
  const parts: Record<string, string> = {};
  for (const part of taipeiParts.formatToParts(at)) if (part.type !== 'literal') parts[part.type] = part.value;
  const index = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday ?? '');
  const values: Record<string, string> = {
    '{{date}}': `${parts.year}-${parts.month}-${parts.day}`,
    '{{time}}': `${parts.hour}:${parts.minute}`,
    '{{weekday}}': WEEKDAY_LABELS[index < 0 ? 0 : index]!,
  };
  return text.replace(/\{\{(?:date|time|weekday)\}\}/g, (match) => values[match]!);
}

// ---- new_messages: a program task. Main lists the new messages of the window by rules; an LLM runs only for a rule with then = 'llm'. ----
export const AGENT_SCHEDULE_RULES_MAX = 20;
export const AGENT_SCHEDULE_LEAVES_MAX = 50;
export const AGENT_SCHEDULE_NEW_MESSAGES_DEFAULT_PER_CHAT = 20;
export const AGENT_SCHEDULE_NEW_MESSAGES_PER_CHAT_MAX = 200;
export const AGENT_SCHEDULE_NEW_MESSAGES_DEFAULT_TEXT_CHARS = 200;
export const AGENT_SCHEDULE_NEW_MESSAGES_TEXT_CHARS_MIN = 20;
export const AGENT_SCHEDULE_NEW_MESSAGES_TEXT_CHARS_MAX = 2_000;
export const AGENT_SCHEDULE_NUMBER_OPS = ['>', '>=', '<', '<=', '==', '!='] as const;
export type AgentScheduleNumberOp = (typeof AGENT_SCHEDULE_NUMBER_OPS)[number];
/** Same values as McpMessageKindSchema / McpMessageDirectionSchema (mcp.ts imports this file, so they are repeated here and tested for equality). */
export const AGENT_SCHEDULE_MESSAGE_KINDS = ['text', 'image', 'video', 'audio', 'file', 'sticker', 'contact', 'event', 'location', 'rich'] as const;
export const AGENT_SCHEDULE_MESSAGE_DIRECTIONS = ['inbound', 'outbound'] as const;
export const AGENT_SCHEDULE_CHAT_NUMBER_METRICS = ['chat.messageCount', 'chat.senderCount', 'chat.textChars', 'run.messageCount', 'run.chatCount', 'run.listedChars'] as const;

const NumberOpSchema = z.enum(AGENT_SCHEDULE_NUMBER_OPS);
const CountValueSchema = z.number().int().min(0).max(1_000_000_000);
const KeywordListSchema = z.array(z.string().trim().min(1).max(AGENT_SCHEDULE_KEYWORD_MAX)).min(1).max(AGENT_SCHEDULE_KEYWORDS_MAX);

/** A text metric: op == / != with one value, or in / not_in with 1..100 values. */
const textLeaf = <M extends string, V extends z.ZodType<string>>(metric: M, value: V) => z.union([
  z.strictObject({ metric: z.literal(metric), op: z.enum(['==', '!=']), value }),
  z.strictObject({ metric: z.literal(metric), op: z.enum(['in', 'not_in']), value: z.array(value).min(1).max(100) }),
]);

/** Leaves of a rule: they describe a chat or the whole run. */
export const AgentScheduleRuleLeafSchema = z.union([
  z.strictObject({ metric: z.enum(AGENT_SCHEDULE_CHAT_NUMBER_METRICS), op: NumberOpSchema, value: CountValueSchema }),
  z.strictObject({ metric: z.literal('chat.keywordHits'), op: NumberOpSchema, value: CountValueSchema, keywords: KeywordListSchema }),
  textLeaf('chat.id', z.string().min(1).max(256)),
  textLeaf('chat.type', ChatTypeSchema),
]);
/** Leaves of messageFilter: they describe one message. */
export const AgentScheduleMessageLeafSchema = z.union([
  textLeaf('message.direction', z.enum(AGENT_SCHEDULE_MESSAGE_DIRECTIONS)),
  textLeaf('message.kind', z.enum(AGENT_SCHEDULE_MESSAGE_KINDS)),
  z.strictObject({ metric: z.literal('message.textContains'), op: z.enum(['any_of', 'none_of']), value: z.array(z.string().min(1).max(AGENT_SCHEDULE_KEYWORD_MAX)).min(1).max(AGENT_SCHEDULE_KEYWORDS_MAX) }),
]);
export type AgentScheduleRuleLeaf = z.infer<typeof AgentScheduleRuleLeafSchema>;
export type AgentScheduleMessageLeaf = z.infer<typeof AgentScheduleMessageLeafSchema>;
export type AgentScheduleLeaf = AgentScheduleRuleLeaf | AgentScheduleMessageLeaf;
export type AgentScheduleCondition = AgentScheduleLeaf | { all: AgentScheduleCondition[] } | { any: AgentScheduleCondition[] };

/** A condition is a leaf or a group; a group holds leaves and at most one more level of groups (2 levels in all). */
function conditionSchema<L extends z.ZodType>(leaf: L) {
  const inner = z.union([z.strictObject({ all: z.array(leaf).min(1).max(AGENT_SCHEDULE_LEAVES_MAX) }), z.strictObject({ any: z.array(leaf).min(1).max(AGENT_SCHEDULE_LEAVES_MAX) })]);
  const child = z.union([leaf, inner]);
  const outer = z.union([z.strictObject({ all: z.array(child).min(1).max(AGENT_SCHEDULE_LEAVES_MAX) }), z.strictObject({ any: z.array(child).min(1).max(AGENT_SCHEDULE_LEAVES_MAX) })]);
  return z.union([leaf, outer]);
}
export const AgentScheduleMessageConditionSchema = conditionSchema(AgentScheduleMessageLeafSchema);
export const AgentScheduleRuleConditionSchema = conditionSchema(AgentScheduleRuleLeafSchema);

export const AGENT_SCHEDULE_RULE_ACTIONS = ['list', 'skip', 'llm'] as const;
export type AgentScheduleRuleAction = (typeof AGENT_SCHEDULE_RULE_ACTIONS)[number];
export const AgentScheduleRuleSchema = z.strictObject({ when: AgentScheduleRuleConditionSchema, then: z.enum(AGENT_SCHEDULE_RULE_ACTIONS) });
export type AgentScheduleRule = z.infer<typeof AgentScheduleRuleSchema>;

/** The number of leaves in a condition tree. */
export function countScheduleLeaves(condition: AgentScheduleCondition): number {
  if ('all' in condition) return condition.all.reduce((sum, child) => sum + countScheduleLeaves(child), 0);
  if ('any' in condition) return condition.any.reduce((sum, child) => sum + countScheduleLeaves(child), 0);
  return 1;
}

/**
 * A program task: Main reads the new messages of the window (all readable chats when targets are empty), drops those that fail
 * messageFilter, and decides per chat with the first matching rule (list when none matches). Only a chat whose rule says llm starts an Agent.
 */
export const AgentScheduleNewMessagesTaskSchema = z.strictObject({
  type: z.literal('new_messages'),
  messageFilter: AgentScheduleMessageConditionSchema.optional(),
  rules: z.array(AgentScheduleRuleSchema).max(AGENT_SCHEDULE_RULES_MAX).optional(),
  maxMessagesPerChat: z.number().int().min(1).max(AGENT_SCHEDULE_NEW_MESSAGES_PER_CHAT_MAX).default(AGENT_SCHEDULE_NEW_MESSAGES_DEFAULT_PER_CHAT),
  maxTextChars: z.number().int().min(AGENT_SCHEDULE_NEW_MESSAGES_TEXT_CHARS_MIN).max(AGENT_SCHEDULE_NEW_MESSAGES_TEXT_CHARS_MAX).default(AGENT_SCHEDULE_NEW_MESSAGES_DEFAULT_TEXT_CHARS),
  sendWhenEmpty: z.boolean().default(false),
}).superRefine((task, ctx) => {
  const leaves = (task.messageFilter ? countScheduleLeaves(task.messageFilter) : 0)
    + (task.rules ?? []).reduce((sum, rule) => sum + countScheduleLeaves(rule.when), 0);
  if (leaves > AGENT_SCHEDULE_LEAVES_MAX) ctx.addIssue({ code: 'custom', message: `A task can have at most ${AGENT_SCHEDULE_LEAVES_MAX} conditions in messageFilter and rules together` });
});

export const AGENT_SCHEDULE_MENTION_MEMBERS_MAX = 20;
export const AgentScheduleForwardActionsSchema = z.strictObject({
  forward: z.boolean().default(true),
  notify: z.boolean().default(false),
  agent: z.strictObject({ prompt: z.string().max(4000).default(''), target: AgentScheduleSendTargetSchema }).nullable().default(null),
  /** Add one todo to the group todo list for each matching message of a group or room. */
  todo: z.boolean().default(false),
});
export type AgentScheduleForwardActions = z.infer<typeof AgentScheduleForwardActionsSchema>;
export const AgentScheduleForwardTaskSchema = z.strictObject({
  type: z.literal('message_forward'),
  match: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('contains'), keywords: z.array(z.string().min(1).max(200).refine((s) => s.trim().length > 0)).min(1).max(20) }),
    z.strictObject({ mode: z.literal('exact'), text: z.string().min(1).max(20000).refine((s) => s.trim().length > 0) }),
    z.strictObject({ mode: z.literal('sender') }),
    /** A new photo whose text (read by the local Windows OCR engine) contains one of the keywords. `verifyUnclear`: an unclear photo goes to the Agent. */
    z.strictObject({
      mode: z.literal('image_text'),
      keywords: z.array(z.string().trim().min(1).max(200)).min(1).max(20),
      verifyUnclear: z.boolean().default(true),
    }),
    /** A new message that mentions the Primary Admin (admin), one of the members, or everyone (all). */
    z.strictObject({
      mode: z.literal('mention'),
      admin: z.boolean().default(false),
      members: z.array(z.strictObject({ accountId: z.string().min(1).max(256), mid: z.string().trim().min(1).max(256), label: z.string().max(200).default('') }))
        .max(AGENT_SCHEDULE_MENTION_MEMBERS_MAX).default([]),
      all: z.boolean().default(false),
    }),
  ]),
  sender: z.strictObject({ accountId: z.string().min(1).max(256), mid: z.string().trim().min(1).max(256), label: z.string().max(200).default('') }).optional(),
  /** Missing means the old behavior: forward only. */
  actions: AgentScheduleForwardActionsSchema.optional(),
}).superRefine((task, ctx) => {
  if (task.match.mode === 'sender' && !task.sender) ctx.addIssue({ code: 'custom', message: 'Sender matching requires an account and sender MID' });
  if (task.match.mode === 'mention') {
    const mids = task.match.members.map((member) => member.mid);
    if (new Set(mids).size !== mids.length) ctx.addIssue({ code: 'custom', message: 'Mention members must be unique' });
    if (!task.match.admin && !task.match.all && mids.length === 0) ctx.addIssue({ code: 'custom', message: 'A mention rule needs at least one mention target' });
  }
  if (task.actions && !task.actions.forward && !task.actions.notify && !task.actions.agent && !task.actions.todo) ctx.addIssue({ code: 'custom', message: 'A forwarding rule needs at least one action' });
  if (task.match.mode === 'image_text') {
    if (!task.actions?.forward) ctx.addIssue({ code: 'custom', message: 'A photo text rule must forward the photo' });
    // The match of a photo text rule is decided later by OCR, so the todo action cannot run at capture time.
    if (task.actions?.todo) ctx.addIssue({ code: 'custom', message: 'A photo text rule cannot add todos' });
    if (task.match.verifyUnclear && !task.actions?.agent) ctx.addIssue({ code: 'custom', message: 'A photo text rule that verifies unclear photos needs an Agent target' });
  }
});
export type AgentScheduleForwardTask = z.infer<typeof AgentScheduleForwardTaskSchema>;
/** The actions of a forward task; a task without `actions` only forwards. */
export function scheduleForwardActions(task: AgentScheduleForwardTask): AgentScheduleForwardActions {
  return task.actions ?? { forward: true, notify: false, agent: null, todo: false };
}
/** Literal, case-sensitive matching against the original text. The mention mode reads the stored mention MIDs ('@all' = everyone). */
export function matchesScheduleForward(task: AgentScheduleForwardTask,
  source: { accountId: string; senderId: string; text: string; kind?: string; mentionIds?: readonly string[]; adminMid?: string | null }): boolean {
  if (task.sender && (task.sender.accountId !== source.accountId || task.sender.mid !== source.senderId)) return false;
  const match = task.match;
  // Photo text is read later by OCR; here only the message kind is checked.
  if (match.mode === 'image_text') return source.kind === 'image';
  if (match.mode === 'mention') {
    const mentioned = new Set(source.mentionIds ?? []);
    return match.members.some((member) => mentioned.has(member.mid))
      || (match.admin && !!source.adminMid && mentioned.has(source.adminMid))
      || (match.all && mentioned.has('@all'));
  }
  return match.mode === 'sender' || (match.mode === 'exact' ? source.text === match.text : match.keywords.some((keyword) => source.text.includes(keyword)));
}

export const AgentScheduleTaskSchema = z.discriminatedUnion('type', [
  AgentScheduleForwardTaskSchema,
  z.strictObject({ type: z.literal('custom') }),
  /** A system message (alarm / reminder): Main sends `text` to LINE at fire time. No Agent job, no provider, no tokens. */
  z.strictObject({ type: z.literal('message'), text: z.string().trim().min(1).max(AGENT_SCHEDULE_MESSAGE_MAX) }),
  z.strictObject({ type: z.literal('summary'), focus: z.string().trim().min(1).max(AGENT_SCHEDULE_FOCUS_MAX).optional() }),
  z.strictObject({
    type: z.literal('keyword_digest'),
    keywords: z.array(z.string().trim().min(1).max(AGENT_SCHEDULE_KEYWORD_MAX)).min(1).max(AGENT_SCHEDULE_KEYWORDS_MAX),
  }),
  AgentScheduleNewMessagesTaskSchema,
]);
export type AgentScheduleTask = z.infer<typeof AgentScheduleTaskSchema>;
export type AgentScheduleNewMessagesTask = Extract<AgentScheduleTask, { type: 'new_messages' }>;

/** program: Main does all the work (message, new_messages). agent: an Agent job does the work. */
export type AgentScheduleExecution = 'program' | 'agent';
export function scheduleExecutionKind(task: Pick<AgentScheduleTask, 'type'>): AgentScheduleExecution {
  return task.type === 'message' || task.type === 'new_messages' || task.type === 'message_forward' ? 'program' : 'agent';
}
/**
 * True when a schedule can be resident: provider claude or agy, a task that can start an LLM (every Agent task, or a new_messages task with a rule
 * that says llm), and a recurrence that is not `once`. A message_forward task is never resident.
 */
export function scheduleResidentEligible(shape: { provider: AgentProvider; task: AgentScheduleTask; recurrence: Pick<AgentScheduleRecurrence, 'kind'> }): boolean {
  return (shape.provider === 'claude' || shape.provider === 'agy') && shape.task.type !== 'message_forward' && scheduleMayUseLlm(shape.task) && shape.recurrence.kind !== 'once';
}
/**
 * An update patch that does not name `resident` and makes a resident schedule not eligible (provider, task or recurrence changed) also clears the option.
 * A patch that names `resident: true` for such a schedule is not changed, so the shape rules reject it.
 */
export function clearIneligibleResident<T extends { provider?: AgentProvider | undefined; task?: AgentScheduleTask | undefined; recurrence?: AgentScheduleRecurrence | undefined; resident?: boolean | undefined; residentRestartHours?: number | undefined }>(
  current: { provider: AgentProvider; task: AgentScheduleTask; recurrence: AgentScheduleRecurrence; resident: boolean }, patch: T): T {
  if (!current.resident || patch.resident !== undefined) return patch;
  const merged = { provider: patch.provider ?? current.provider, task: patch.task ?? current.task, recurrence: patch.recurrence ?? current.recurrence };
  if (scheduleResidentEligible(merged)) return patch;
  const { residentRestartHours: _hours, ...rest } = patch;
  return { ...rest, resident: false } as T;
}
/** True when a run of the task can start an LLM: every Agent task, and a new_messages task with a rule that says llm. */
export function scheduleMayUseLlm(task: AgentScheduleTask): boolean {
  if (task.type === 'message_forward') return task.match.mode === 'image_text' && task.match.verifyUnclear;
  if (task.type === 'message') return false;
  if (task.type === 'new_messages') return (task.rules ?? []).some((rule) => rule.then === 'llm');
  return true;
}

export const AgentScheduleWindowSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('since_last_run') }),
  z.strictObject({ mode: z.literal('lookback'), minutes: z.number().int().min(AGENT_SCHEDULE_LOOKBACK_MIN_MINUTES).max(AGENT_SCHEDULE_LOOKBACK_MAX_MINUTES) }),
]);
export type AgentScheduleWindow = z.infer<typeof AgentScheduleWindowSchema>;

/**
 * primary_admin (default): at fire time Main resolves the Agent account's direct chat with the current Primary Admin.
 * record_only: nothing is sent; the Agent's reply stays in the run history (agent tasks only).
 */
export const AgentScheduleDeliverySchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('primary_admin') }),
  z.strictObject({ mode: z.literal('record_only') }),
  z.strictObject({ mode: z.literal('line_target'), target: AgentScheduleSendTargetSchema }),
]);
export type AgentScheduleDelivery = z.infer<typeof AgentScheduleDeliverySchema>;

/** Cross-field rules shared by create, update (on the merged result) and the MCP tools. Returns an error message or null. */
export function agentScheduleShapeError(shape: {
  prompt: string; targets: readonly AgentScheduleTarget[]; task: AgentScheduleTask; delivery?: AgentScheduleDelivery | undefined; recurrence?: AgentScheduleRecurrence | undefined;
  /** The resident option. An absent provider is not checked (a patch without a provider is checked on the merged shape). */
  provider?: AgentProvider | undefined; resident?: boolean | undefined; residentRestartHours?: number | null | undefined;
}): string | null {
  const keys = new Set(shape.targets.map(scheduleTargetKey));
  if (keys.size !== shape.targets.length) return 'Targets must be unique';
  if (shape.resident === true) {
    if (shape.provider !== undefined && shape.provider !== 'claude' && shape.provider !== 'agy') return 'A resident schedule needs the Claude or AGY provider';
    if (shape.task.type === 'message_forward' || !scheduleMayUseLlm(shape.task)) return 'Only a schedule that can start an Agent can be resident';
    if (shape.recurrence?.kind === 'once') return 'A one-time schedule cannot be resident';
    const hours = shape.residentRestartHours;
    if (hours != null && (!Number.isInteger(hours) || hours < AGENT_SCHEDULE_RESIDENT_RESTART_MIN_HOURS || hours > AGENT_SCHEDULE_RESIDENT_RESTART_MAX_HOURS)) {
      return `Restart hours must be ${AGENT_SCHEDULE_RESIDENT_RESTART_MIN_HOURS} to ${AGENT_SCHEDULE_RESIDENT_RESTART_MAX_HOURS}`;
    }
  } else if (shape.residentRestartHours != null) return 'Restart hours need a resident schedule';
  if (shape.recurrence && (shape.recurrence.kind === 'message') !== (shape.task.type === 'message_forward')) return 'Message event recurrence is only valid for message forwarding';
  if (shape.task.type === 'message_forward') {
    // Empty targets mean all readable chats of the Agent and Primary Admin accounts.
    const actions = scheduleForwardActions(shape.task);
    if (actions.forward) {
      if (shape.delivery?.mode !== 'line_target') return 'Message forwarding requires an explicit LINE destination';
      const destination = shape.delivery.target;
      if (destination.chatType === 'room' || destination.chatType === 'community') return 'Message forwarding requires a destination that supports original images and files';
      if (shape.targets.some((source) => source.accountId === destination.accountId && source.chatType === destination.chatType && source.chatId === destination.chatId)) return 'Forwarding source and destination must differ';
    } else if (shape.delivery?.mode !== 'record_only') return 'A rule without forwarding must use record-only delivery';
    const sender = shape.task.sender;
    if (sender && shape.targets.length > 0 && !shape.targets.some((source) => source.accountId === sender.accountId)) return 'Sender account must belong to the selected sources';
    return null;
  }
  if (shape.task.type === 'message') {
    if (shape.targets.length > 0) return 'A system message does not read chats';
    if (shape.delivery?.mode === 'record_only') return 'A system message must be delivered to LINE';
    return null;
  }
  if (shape.task.type === 'new_messages') {
    // 0..20 targets (none = all readable chats) and no prompt needed.
    if (shape.delivery?.mode === 'record_only') return 'A new_messages task must be delivered to LINE';
    return null;
  }
  if (shape.task.type === 'custom' && shape.prompt.trim().length === 0) return 'A custom task needs a prompt';
  if (shape.task.type !== 'custom' && shape.targets.length === 0) return 'This task needs at least one target';
  return null;
}
const shapeRefine = (shape: {
  prompt?: string | undefined; targets?: readonly AgentScheduleTarget[] | undefined; task?: AgentScheduleTask | undefined;
  delivery?: AgentScheduleDelivery | undefined;
  recurrence?: AgentScheduleRecurrence | undefined;
  provider?: AgentProvider | undefined; resident?: boolean | undefined; residentRestartHours?: number | null | undefined;
}, ctx: z.RefinementCtx) => {
  const message = agentScheduleShapeError({ prompt: shape.prompt ?? '', targets: shape.targets ?? [], task: shape.task ?? { type: 'custom' },
    delivery: shape.delivery ?? { mode: 'primary_admin' }, recurrence: shape.recurrence,
    provider: shape.provider, resident: shape.resident, residentRestartHours: shape.residentRestartHours });
  if (message) ctx.addIssue({ code: 'custom', message });
};

export const AgentScheduleSchema = z.strictObject({
  scheduleId: z.uuid(),
  title: z.string().min(1).max(AGENT_SCHEDULE_TITLE_MAX),
  prompt: z.string().max(AGENT_SCHEDULE_PROMPT_MAX),
  provider: AgentProviderSchema,
  recurrence: AgentScheduleRecurrenceSchema,
  timezone: AgentScheduleTimezoneSchema,
  targets: z.array(AgentScheduleTargetSchema).max(AGENT_SCHEDULE_MAX_TARGETS),
  task: AgentScheduleTaskSchema,
  window: AgentScheduleWindowSchema,
  delivery: AgentScheduleDeliverySchema,
  jitterMinutes: z.number().int().min(0).max(AGENT_SCHEDULE_JITTER_MAX_MINUTES),
  /** True: the runs share one resident provider process. Only an Agent schedule with provider claude or agy. */
  resident: z.boolean(),
  /** Process age in hours at which the next run starts a new process; null when the schedule is not resident. */
  residentRestartHours: z.number().int().min(AGENT_SCHEDULE_RESIDENT_RESTART_MIN_HOURS).max(AGENT_SCHEDULE_RESIDENT_RESTART_MAX_HOURS).nullable(),
  enabled: z.boolean(),
  /** Derived from the task (scheduleExecutionKind / scheduleMayUseLlm); never stored. */
  execution: z.enum(['program', 'agent']),
  mayUseLlm: z.boolean(),
  nextFireAt: TimestampSchema.nullable(),
  lastFireAt: TimestampSchema.nullable(),
  lastOutcome: AgentScheduleRunOutcomeSchema.nullable(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  /** Set by the external list_schedules only: `external` when the external client created the schedule, `app` otherwise. */
  managedBy: z.enum(['external', 'app']).optional(),
});
export type AgentSchedule = z.infer<typeof AgentScheduleSchema>;

export const AgentScheduleRunSchema = z.strictObject({
  forwarding:z.strictObject({sourceTitle:z.string(),accountId:z.string(),senderName:z.string(),senderId:z.string(),
    /** Mention rules only: state of the notification and of the Agent job, and the safe error code of a failed or skipped Agent job. */
    notifyState:z.string().nullable().optional(),agentState:z.string().nullable().optional(),agentError:z.string().nullable().optional(),
    parts:z.array(z.strictObject({kind:z.string(),filename:z.string().nullable(),state:z.string(),errorCode:z.string().nullable()})).max(101)}).optional(),
  runId: z.uuid(),
  scheduleId: z.uuid(),
  scheduledFor: TimestampSchema,
  outcome: AgentScheduleRunOutcomeSchema,
  jobId: z.string().min(1).nullable(),
  /** At most 200 characters of the run job's reply (agent runs that completed); null otherwise. The full reply is read through the job. */
  replyPreview: z.string().max(400).nullable(),
  createdAt: TimestampSchema,
});
export type AgentScheduleRun = z.infer<typeof AgentScheduleRunSchema>;

/** Editable fields shared by the UI (IPC) and the Agent (MCP). `prompt` is extra instructions unless the task is custom. */
const scheduleFields = {
  title: z.string().trim().min(1).max(AGENT_SCHEDULE_TITLE_MAX),
  prompt: z.string().trim().max(AGENT_SCHEDULE_PROMPT_MAX),
  provider: AgentProviderSchema,
  recurrence: AgentScheduleRecurrenceSchema,
  timezone: AgentScheduleTimezoneSchema,
  targets: z.array(AgentScheduleTargetSchema).max(AGENT_SCHEDULE_MAX_TARGETS),
  task: AgentScheduleTaskSchema,
  window: AgentScheduleWindowSchema,
  delivery: AgentScheduleDeliverySchema,
  /** Random delay of 0..5 minutes after each nominal time; 0 = none. */
  jitterMinutes: z.number().int().min(0).max(AGENT_SCHEDULE_JITTER_MAX_MINUTES),
  enabled: z.boolean(),
  /** Resident process option. The UI sets it; the MCP tools never do. */
  resident: z.boolean(),
  residentRestartHours: z.number().int().min(AGENT_SCHEDULE_RESIDENT_RESTART_MIN_HOURS).max(AGENT_SCHEDULE_RESIDENT_RESTART_MAX_HOURS),
};
export const AgentScheduleCreateInputSchema = z.strictObject({
  title: scheduleFields.title,
  prompt: scheduleFields.prompt.default(''),
  provider: scheduleFields.provider,
  recurrence: scheduleFields.recurrence,
  timezone: scheduleFields.timezone.default(AGENT_SCHEDULE_DEFAULT_TIMEZONE),
  targets: scheduleFields.targets.default([]),
  task: scheduleFields.task.default({ type: 'custom' }),
  window: scheduleFields.window.default({ mode: 'since_last_run' }),
  delivery: scheduleFields.delivery.default({ mode: 'primary_admin' }),
  jitterMinutes: scheduleFields.jitterMinutes.default(0),
  enabled: scheduleFields.enabled.default(true),
  /** Absent = not resident. */
  resident: scheduleFields.resident.optional(),
  /** Default 24 when the schedule is resident and the field is absent (applied by the schedule repository). */
  residentRestartHours: scheduleFields.residentRestartHours.optional(),
}).superRefine(shapeRefine);
export type AgentScheduleCreateInput = z.infer<typeof AgentScheduleCreateInputSchema>;
export const AgentScheduleUpdatePatchSchema = z.strictObject({
  title: scheduleFields.title.optional(),
  prompt: scheduleFields.prompt.optional(),
  provider: scheduleFields.provider.optional(),
  recurrence: scheduleFields.recurrence.optional(),
  timezone: scheduleFields.timezone.optional(),
  targets: scheduleFields.targets.optional(),
  task: scheduleFields.task.optional(),
  window: scheduleFields.window.optional(),
  delivery: scheduleFields.delivery.optional(),
  jitterMinutes: scheduleFields.jitterMinutes.optional(),
  enabled: scheduleFields.enabled.optional(),
  resident: scheduleFields.resident.optional(),
  residentRestartHours: scheduleFields.residentRestartHours.optional(),
}).refine((patch) => Object.keys(patch).length > 0, 'At least one field is required');
export type AgentScheduleUpdatePatch = z.infer<typeof AgentScheduleUpdatePatchSchema>;

// ---- Internal MCP tools (never in McpToolNameSchema / external token scopes) ----
export const LIST_SCHEDULES_TOOL_NAME = 'list_schedules' as const;
export const CREATE_SCHEDULE_TOOL_NAME = 'create_schedule' as const;
export const UPDATE_SCHEDULE_TOOL_NAME = 'update_schedule' as const;
export const DELETE_SCHEDULE_TOOL_NAME = 'delete_schedule' as const;
export const SCHEDULE_TOOL_NAMES = [LIST_SCHEDULES_TOOL_NAME, CREATE_SCHEDULE_TOOL_NAME, UPDATE_SCHEDULE_TOOL_NAME, DELETE_SCHEDULE_TOOL_NAME] as const;
export type ScheduleToolName = (typeof SCHEDULE_TOOL_NAMES)[number];
export const isScheduleToolName = (value: unknown): value is ScheduleToolName => (SCHEDULE_TOOL_NAMES as readonly unknown[]).includes(value);

/** Tool-only convenience: a one-time run N minutes from now. Main converts it to { kind: 'once', at }. */
export const AGENT_SCHEDULE_IN_MINUTES_MAX = 10_080;
export const ScheduleToolRecurrenceSchema = z.union([
  AgentScheduleRecurrenceSchema,
  z.strictObject({ kind: z.literal('once'), inMinutes: z.number().int().min(1).max(AGENT_SCHEDULE_IN_MINUTES_MAX) }),
]);
export type ScheduleToolRecurrence = z.infer<typeof ScheduleToolRecurrenceSchema>;

export const LIST_SCHEDULES_STATUS_VALUES = ['active', 'disabled', 'all'] as const;
export const ListSchedulesToolInputSchema = z.strictObject({ status: z.enum(LIST_SCHEDULES_STATUS_VALUES).default('active') });
export const CreateScheduleToolInputSchema = z.strictObject({
  title: scheduleFields.title,
  prompt: scheduleFields.prompt.optional(),
  provider: scheduleFields.provider.optional(),
  recurrence: ScheduleToolRecurrenceSchema,
  timezone: scheduleFields.timezone.optional(),
  targets: scheduleFields.targets.optional(),
  task: scheduleFields.task.optional(),
  window: scheduleFields.window.optional(),
  delivery: scheduleFields.delivery.optional(),
  jitterMinutes: scheduleFields.jitterMinutes.optional(),
  enabled: scheduleFields.enabled.optional(),
}).superRefine((shape, ctx) => {
  // The tool defaults the task to summary when chats are given, else custom.
  shapeRefine({ ...shape, recurrence: shape.recurrence.kind === 'once' && 'inMinutes' in shape.recurrence ? undefined : shape.recurrence,
    task: shape.task ?? ((shape.targets ?? []).length > 0 ? { type: 'summary' } : { type: 'custom' }) }, ctx);
});
export const UpdateScheduleToolInputSchema = z.strictObject({
  scheduleId: z.uuid(),
  title: scheduleFields.title.optional(),
  prompt: scheduleFields.prompt.optional(),
  provider: scheduleFields.provider.optional(),
  recurrence: ScheduleToolRecurrenceSchema.optional(),
  timezone: scheduleFields.timezone.optional(),
  targets: scheduleFields.targets.optional(),
  task: scheduleFields.task.optional(),
  window: scheduleFields.window.optional(),
  delivery: scheduleFields.delivery.optional(),
  jitterMinutes: scheduleFields.jitterMinutes.optional(),
  enabled: scheduleFields.enabled.optional(),
}).refine((input) => Object.keys(input).length > 1, 'At least one field to change is required');
export const DeleteScheduleToolInputSchema = z.strictObject({ scheduleId: z.uuid() });
export const ListSchedulesToolOutputSchema = z.strictObject({ toolName: z.literal(LIST_SCHEDULES_TOOL_NAME), schedules: z.array(AgentScheduleSchema).max(200) });
export const CreateScheduleToolOutputSchema = z.strictObject({
  toolName: z.literal(CREATE_SCHEDULE_TOOL_NAME),
  schedule: AgentScheduleSchema,
  /** Asia/Taipei display of nextFireAt (YYYY-MM-DD HH:mm), or null when there is none. */
  nextFireAtTaipei: z.string().nullable(),
  /** Where the result goes, as the user should read it: a chat title or 「管理員」. */
  deliveryLabel: z.string(),
});
export const UpdateScheduleToolOutputSchema = z.strictObject({ toolName: z.literal(UPDATE_SCHEDULE_TOOL_NAME), schedule: AgentScheduleSchema });
export const DeleteScheduleToolOutputSchema = z.strictObject({ toolName: z.literal(DELETE_SCHEDULE_TOOL_NAME), deleted: z.literal(true), scheduleId: z.uuid() });
export type ListSchedulesToolOutput = z.infer<typeof ListSchedulesToolOutputSchema>;

// ---- IPC payloads ----
export const AgentScheduleListRunsInputSchema = z.strictObject({
  scheduleId: z.uuid(),
  limit: z.number().int().min(1).max(AGENT_SCHEDULE_RUNS_MAX_LIMIT).default(20),
});

/** Form values of a new_messages schedule; the preview reads and evaluates the latest window that ends now. It never sends and never starts a job. */
export const AgentSchedulePreviewNewMessagesInputSchema = z.strictObject({
  task: AgentScheduleNewMessagesTaskSchema,
  targets: z.array(AgentScheduleTargetSchema).max(AGENT_SCHEDULE_MAX_TARGETS).default([]),
  window: AgentScheduleWindowSchema.default({ mode: 'since_last_run' }),
  /** Only the default lookback of since_last_run uses it (default: daily). */
  recurrence: AgentScheduleRecurrenceSchema.optional(),
  /** The delivery of the form; the preview removes the lists that this delivery chat received, as a real run does. */
  delivery: AgentScheduleDeliverySchema.optional(),
});
export type AgentSchedulePreviewNewMessagesInput = z.input<typeof AgentSchedulePreviewNewMessagesInputSchema>;
/** The parsed form (defaults applied) that Main receives. */
export type AgentSchedulePreviewNewMessagesRequest = z.output<typeof AgentSchedulePreviewNewMessagesInputSchema>;
export const AgentSchedulePreviewChatSchema = z.strictObject({
  accountId: z.string(),
  chatType: ChatTypeSchema,
  chatId: z.string(),
  title: z.string(),
  messageCount: z.number().int().min(0),
  senderCount: z.number().int().min(0),
  action: z.enum(AGENT_SCHEDULE_RULE_ACTIONS),
  /** The formatted text of the chat (what a list action sends). */
  text: z.string(),
});
export const AgentSchedulePreviewNewMessagesOutputSchema = z.strictObject({
  from: TimestampSchema,
  to: TimestampSchema,
  chats: z.array(AgentSchedulePreviewChatSchema),
  messageCount: z.number().int().min(0),
  chatCount: z.number().int().min(0),
  /** Length of the text when every chat is listed. */
  listedChars: z.number().int().min(0),
  /** True when the read stopped at the message cap of one run. */
  incomplete: z.boolean(),
});
export type AgentSchedulePreviewNewMessagesOutput = z.infer<typeof AgentSchedulePreviewNewMessagesOutputSchema>;

export const AgentScheduleListTargetsInputSchema = z.strictObject({
  /** read: chats a schedule may read (communities included); delivery: chats it may send to. */
  purpose: z.enum(['read', 'delivery']).default('read'),
  query: z.string().trim().max(100).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});

// ---- Time math ----
type LocalParts = { year: number; month: number; day: number; hour: number; minute: number };

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(timezone, formatter);
  }
  return formatter;
}

function localParts(instant: Date, timezone: string): LocalParts & { second: number } {
  const out: Record<string, number> = {};
  for (const part of formatterFor(timezone).formatToParts(instant)) {
    if (part.type !== 'literal') out[part.type] = Number(part.value);
  }
  return { year: out.year!, month: out.month!, day: out.day!, hour: (out.hour ?? 0) % 24, minute: out.minute!, second: out.second! };
}

/** UTC offset in ms of `timezone` at `instant`. */
function offsetMs(instant: Date, timezone: string): number {
  const p = localParts(instant, timezone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(instant.getTime() / 1000) * 1000;
}

/** Converts a wall-clock time in `timezone` to an instant. A time skipped by DST moves forward; an ambiguous one picks the first. */
function zonedToInstant(p: LocalParts, timezone: string): Date {
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
  let guess = wall - offsetMs(new Date(wall), timezone);
  guess = wall - offsetMs(new Date(guess), timezone);
  const settled = new Date(guess);
  const back = localParts(settled, timezone);
  if (back.hour === p.hour && back.minute === p.minute && back.day === p.day) return settled;
  // Wall time does not exist (DST gap): use the earlier offset so the result lands just after the gap.
  return new Date(wall - offsetMs(new Date(wall - 24 * 3_600_000), timezone));
}

const SEARCH_DAYS_CRON = 366;

function matchesCronDay(cron: ParsedCron, month: number, dayOfMonth: number, dayOfWeek: number): boolean {
  if (!cron.month.values.has(month)) return false;
  const domOk = cron.dayOfMonth.values.has(dayOfMonth);
  const dowOk = cron.dayOfWeek.values.has(dayOfWeek);
  // Standard cron: when both day fields are restricted, either one matches; otherwise the restricted one decides.
  if (!cron.dayOfMonth.star && !cron.dayOfWeek.star) return domOk || dowOk;
  return domOk && dowOk;
}

/**
 * Next fire time strictly after `after`, or null when there is none (an elapsed `once`, or a cron with no match within 366 days).
 * Times are evaluated in the schedule's IANA `timezone`.
 */
export function nextFireAfter(recurrence: AgentScheduleRecurrence, timezone: string, after: Date): Date | null {
  if (recurrence.kind === 'message') return null;
  const afterMs = after.getTime();
  if (!Number.isFinite(afterMs)) return null;
  if (recurrence.kind === 'once') {
    const at = new Date(recurrence.at);
    return at.getTime() > afterMs ? at : null;
  }
  if (recurrence.kind === 'interval') {
    const anchor = new Date(recurrence.anchorAt).getTime();
    const step = recurrence.everyMinutes * 60_000;
    if (!Number.isFinite(anchor) || recurrence.everyMinutes < AGENT_SCHEDULE_INTERVAL_MIN_MINUTES) return null;
    if (anchor > afterMs) return new Date(anchor);
    return new Date(anchor + (Math.floor((afterMs - anchor) / step) + 1) * step);
  }
  const start = localParts(after, timezone);
  let timesOfDay: Array<[number, number]>;
  let dayMatches: (month: number, dom: number, dow: number) => boolean;
  let searchDays: number;
  if (recurrence.kind === 'daily' || recurrence.kind === 'weekly') {
    const [h, m] = recurrence.time.split(':').map(Number) as [number, number];
    timesOfDay = [[h, m]];
    const days = recurrence.kind === 'weekly' ? new Set(recurrence.days) : null;
    dayMatches = (_month, _dom, dow) => days === null || days.has(dow);
    searchDays = 9;
  } else {
    const parsed = validateCron(recurrence.expression);
    if (!parsed.valid) return null;
    const cron = parsed.cron;
    const hours = [...cron.hour.values].sort((a, b) => a - b);
    const minutes = [...cron.minute.values].sort((a, b) => a - b);
    timesOfDay = hours.flatMap((h) => minutes.map((m): [number, number] => [h, m]));
    dayMatches = (month, dom, dow) => matchesCronDay(cron, month, dom, dow);
    searchDays = SEARCH_DAYS_CRON;
  }
  for (let offset = 0; offset <= searchDays; offset++) {
    const day = new Date(Date.UTC(start.year, start.month - 1, start.day + offset));
    const year = day.getUTCFullYear(), month = day.getUTCMonth() + 1, dom = day.getUTCDate(), dow = day.getUTCDay();
    if (!dayMatches(month, dom, dow)) continue;
    for (const [hour, minute] of timesOfDay) {
      const candidate = zonedToInstant({ year, month, day: dom, hour, minute }, timezone);
      if (candidate.getTime() > afterMs) return candidate;
    }
  }
  return null;
}
