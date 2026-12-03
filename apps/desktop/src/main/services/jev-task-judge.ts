import type { AgentTaskDriftTarget, AgentTaskJevCandidate, AgentTaskJevMessageContext, AgentTaskJevMessageInput, AgentTaskJevMessageView } from '@line-agent/database';
import { formatTaipei } from './agent-schedule-prompt.js';
import type { JevSettings } from './jev-settings.js';
import type { JevUsageTracker } from './jev-usage.js';

/** The Jev (TypeSafe AI) decision model: which open Agent task must see one new LINE message. */
export const JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const JEV_MODEL = 'jev-latest';
export const JEV_TIMEOUT_MS = 5_000;
/** A task wins when its probability is at least this value. */
export const JEV_TASK_THRESHOLD = 0.5;
const CACHE_MS = 600_000;
const CACHE_MAX = 2_000;
const DIAGNOSTIC_INTERVAL_MS = 600_000;
const RECENT_MESSAGES = 10;
const MESSAGE_TEXT_MAX = 500;
const TASK_TEXT_MAX = 2_000;
const CRITERION_MAX = 500;
const NOTEBOOK_ENTRIES = 10;

export const JEV_INSTRUCTIONS = 'The state has one new LINE message, the recent messages of the same chat, and the open tasks. Which open task must see this message? '
  + 'A message that replies to the last Agent message of a task belongs to that task, also when the message asks a question back. '
  + 'Pick none when the message is not about any task and does not reply to an Agent message of a task.';
export const JEV_NONE_CRITERION = 'The message is about another subject and does not reply to an Agent message of an open task.';

/** One message to judge. It is stored or not stored yet. `messageId` (with the chat) is the cache key. */
export interface JevJudgeMessage {
  accountId: string;
  chatType: string;
  chatId: string;
  messageId?: string;
  senderId: string;
  text: string;
  kind?: string;
  replyToMessageId: string | null;
  occurredAt: Date;
}

/** The answer of one relation question: the top choice and the probability of each choice (0 when the answer has none). */
export interface JevRelation { taskId: string; top: JevRelationChoice; reply: number; info: number; forgot: number }
export type JevRelationChoice = 'reply' | 'info' | 'forgot' | 'unrelated';
/** The extra answers of the same request. `moment` is null when the answer is missing or not valid. `relations` holds only valid answers. */
export interface JevExtras { relations: JevRelation[]; moment: { good: boolean; probability: number } | null }

/** `extras` is present only when at least one extra answer is valid. */
export type JevJudgeResult =
  | { kind: 'task'; taskId: string; probability: number; confidence: number; extras?: JevExtras }
  | { kind: 'none'; probability: number; extras?: JevExtras }
  | { kind: 'unavailable'; code: string };

/** The reads of the judge. AgentTaskRepository implements them. */
export interface JevJudgeStore {
  listJevCandidates(): Promise<AgentTaskJevCandidate[]>;
  jevMessageContext(input: AgentTaskJevMessageInput): Promise<AgentTaskJevMessageContext>;
  /** The message triggers that name the chat of the message. Without it (or when it fails) the request has no extra questions. */
  driftTargets?(chat: { accountId: string; chatType: string; chatId: string }): Promise<AgentTaskDriftTarget[]>;
}

export interface JevTaskJudgeOptions {
  settings: Pick<JevSettings, 'read'>;
  /** The stored usage record: the day count for the daily limit, and the counters of each answer. */
  usage: Pick<JevUsageTracker, 'snapshot' | 'recordCall' | 'recordFailure'>;
  store: JevJudgeStore;
  /** Global fetch by default. A test passes its own. */
  fetch?: typeof fetch;
  now?: () => Date;
  /** One safe code (no text). The judge calls it at most once per code in 10 minutes. */
  onUnavailable?: (code: string) => void;
}

const clip = (text: string, max: number): string => text.length > max ? `${text.slice(0, max)}...` : text;
export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** `usage.input_tokens` of the Jev answer. 0 when it is missing or not a whole number. */
export const inputTokensOf = (answer: unknown): number => {
  const usage = isRecord(answer) ? answer['usage'] : undefined;
  const tokens = isRecord(usage) ? usage['input_tokens'] : undefined;
  return typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : 0;
};
const localTime = (date: Date): string => `${formatTaipei(date)} (Asia/Taipei)`;

export class JevFailure extends Error {
  constructor(readonly jevCode: string) { super(jevCode); this.name = 'JevFailure'; }
}

/** One request to the Jev endpoint. The key goes only into the Authorization header. A failure is a JevFailure that carries a code and nothing else. */
export async function postJev(fetchImpl: typeof fetch | undefined, apiKey: string, body: unknown): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), JEV_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await (fetchImpl ?? fetch)(JEV_ENDPOINT, { method: 'POST', signal: controller.signal,
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } catch (error) {
      throw new JevFailure(controller.signal.aborted || (isRecord(error) && error['name'] === 'AbortError') ? 'jev_timeout' : 'jev_network');
    }
    if (!response.ok) {
      if (response.status === 402) throw new JevFailure('jev_no_credit');
      let noFunds = false;
      try { noFunds = (await response.text()).toLowerCase().includes('out of funds'); } catch { /* The code comes from the status. */ }
      throw new JevFailure(noFunds ? 'jev_no_credit' : `jev_http_${response.status}`);
    }
    try { return await response.json(); }
    catch (error) { throw new JevFailure(controller.signal.aborted || (isRecord(error) && error['name'] === 'AbortError') ? 'jev_timeout' : 'jev_bad_response'); }
  } finally { clearTimeout(timer); }
}

export class JevTaskJudge {
  private readonly cache = new Map<string, { at: number; result: Promise<JevJudgeResult> }>();
  private readonly reported = new Map<string, number>();

  constructor(private readonly options: JevTaskJudgeOptions) {}

  /** Never throws. One decision per message key for 10 minutes: two callers in flight share one request. */
  judge(message: JevJudgeMessage): Promise<JevJudgeResult> {
    const now = this.now();
    const key = message.messageId ? JSON.stringify([message.accountId, message.chatType, message.chatId, message.messageId]) : null;
    if (key) {
      const hit = this.cache.get(key);
      if (hit && now.getTime() - hit.at < CACHE_MS) return hit.result;
    }
    const result = this.decide(message).then((value) => this.noteResult(value), () => this.noteResult({ kind: 'unavailable', code: 'jev_internal' }));
    // A missing configuration is not kept: the user can fix it at once. Every other result stays for the message, also a failure, so the second caller does not wait again.
    if (key) {
      this.cache.set(key, { at: now.getTime(), result });
      void result.then((value) => { if (value.kind === 'unavailable' && value.code === 'jev_not_configured') this.cache.delete(key); });
      this.trimCache(now.getTime());
    }
    return result;
  }

  private now(): Date { return this.options.now?.() ?? new Date(); }

  private trimCache(nowMs: number): void {
    if (this.cache.size <= CACHE_MAX) return;
    for (const [key, entry] of this.cache) {
      if (nowMs - entry.at >= CACHE_MS || this.cache.size > CACHE_MAX) this.cache.delete(key);
    }
  }

  private noteResult(result: JevJudgeResult): JevJudgeResult {
    if (result.kind !== 'unavailable' || result.code === 'jev_not_configured') return result;
    void this.options.usage.recordFailure(result.code);
    const nowMs = this.now().getTime();
    const last = this.reported.get(result.code);
    if (last === undefined || nowMs - last >= DIAGNOSTIC_INTERVAL_MS) {
      this.reported.set(result.code, nowMs);
      try { this.options.onUnavailable?.(result.code); } catch { /* A diagnostic never changes the decision. */ }
    }
    return result;
  }

  private async decide(message: JevJudgeMessage): Promise<JevJudgeResult> {
    let credentials: { enabled: boolean; apiKey: string | null; dailyLimit: number | null };
    try { credentials = await this.options.settings.read(); } catch { return { kind: 'unavailable', code: 'jev_not_configured' }; }
    if (!credentials.enabled || !credentials.apiKey) return { kind: 'unavailable', code: 'jev_not_configured' };
    let candidates: AgentTaskJevCandidate[];
    let context: AgentTaskJevMessageContext;
    try {
      candidates = await this.options.store.listJevCandidates();
      if (candidates.length === 0) return { kind: 'none', probability: 0 };
      context = await this.options.store.jevMessageContext({ accountId: message.accountId, chatType: message.chatType, chatId: message.chatId,
        ...(message.messageId ? { messageId: message.messageId } : {}), senderId: message.senderId, replyToMessageId: message.replyToMessageId,
        before: message.occurredAt, limit: RECENT_MESSAGES });
    } catch { return { kind: 'unavailable', code: 'jev_store_error' }; }
    // The extra questions cover the tasks whose message trigger names this chat. A failed lookup only drops the extra questions.
    let relationTasks: AgentTaskJevCandidate[] = [];
    try {
      const targets = await this.options.store.driftTargets?.({ accountId: message.accountId, chatType: message.chatType, chatId: message.chatId }) ?? [];
      const taskIds = new Set(targets.map((target) => target.taskId));
      relationTasks = candidates.filter((task) => taskIds.has(task.taskId));
    } catch { relationTasks = []; }
    const body = buildJevRequest(message, context, candidates, relationTasks);
    // No limit (null) never stops a call. The count of the Asia/Taipei day is in the stored usage record, so it survives a restart.
    if (credentials.dailyLimit !== null && (await this.options.usage.snapshot()).dayCalls >= credentials.dailyLimit) return { kind: 'unavailable', code: 'jev_daily_limit' };
    try {
      const answer = await this.post(credentials.apiKey, body);
      void this.options.usage.recordCall(inputTokensOf(answer));
      const result = interpretAnswer(answer, candidates);
      if (result.kind === 'unavailable') return result;
      const extras = interpretExtras(answer, relationTasks);
      return extras ? { ...result, extras } : result;
    } catch (error) {
      return { kind: 'unavailable', code: error instanceof JevFailure ? error.jevCode : 'jev_network' };
    }
  }

  /** One request. The key goes only into the Authorization header. A failure carries a code and nothing else. */
  private post(apiKey: string, body: unknown): Promise<unknown> {
    return postJev(this.options.fetch, apiKey, body);
  }
}

/** The task options in the request are `task<number>`. */
export const jevTaskOption = (number: number): string => `task${number}`;

const viewLine = (view: AgentTaskJevMessageView): Record<string, string> => ({
  time: localTime(view.at), sender: view.isAgent ? 'Agent' : view.senderName || 'unknown', text: clip(view.text, MESSAGE_TEXT_MAX) });

/** The exact request body of the Jev call. */
export function buildJevRequest(message: JevJudgeMessage, context: AgentTaskJevMessageContext, candidates: readonly AgentTaskJevCandidate[],
  relationTasks: readonly AgentTaskJevCandidate[] = []): Record<string, unknown> {
  const criteria: Record<string, string> = {};
  const tasks = candidates.map((task) => {
    const notebook = task.notes.slice(0, NOTEBOOK_ENTRIES).map((note) => `${note.key}: ${note.value}`);
    const triggers = task.triggers.map((trigger) => ({
      ...(trigger.note ? { note: clip(trigger.note, MESSAGE_TEXT_MAX) } : {}),
      ...(trigger.chatTitles.length > 0 ? { chats: trigger.chatTitles } : {}),
      ...(trigger.senderNames.length > 0 ? { senders: trigger.senderNames } : {}) }));
    const notes = task.triggers.map((trigger) => trigger.note).filter((note): note is string => Boolean(note)).join(' ');
    criteria[jevTaskOption(task.number)] = clip(`The message replies to the Agent about task #${task.number}, or gives information for this task: ${task.goal}. ${notes}`.trim(), CRITERION_MAX);
    const entry = { option: jevTaskOption(task.number), goal: task.goal, ...(task.stageNote ? { stage_note: task.stageNote } : {}),
      ...(notebook.length > 0 ? { notebook } : {}), message_triggers: triggers };
    // One task is at most 2000 characters: the free text parts are cut, the structure stays.
    return JSON.stringify(entry).length > TASK_TEXT_MAX ? shrinkTask(entry) : entry;
  });
  criteria['none'] = JEV_NONE_CRITERION;
  return {
    model: JEV_MODEL,
    state: {
      message: { chat: context.chatTitle || message.chatType, sender: context.senderName || 'unknown', time: localTime(message.occurredAt),
        text: clip(message.text, MESSAGE_TEXT_MAX), ...(message.kind && message.kind !== 'text' ? { type: message.kind } : {}),
        ...(context.quoted ? { replies_to: viewLine(context.quoted) } : {}) },
      recent_messages: context.recent.map(viewLine),
      open_tasks: tasks,
    },
    questions: { which_task: { type: 'choice', instructions: JEV_INSTRUCTIONS, criteria }, ...extraQuestions(relationTasks) },
  };
}

/** The question name of the relation of the message to one task. */
export const jevRelationQuestion = (number: number): string => `relation_task${number}`;
export const JEV_MOMENT_QUESTION = 'moment';

const RELATION_OPTIONS: readonly JevRelationChoice[] = ['reply', 'info', 'forgot', 'unrelated'];

/** One relation question for each task and one moment question for the chat. No task: no extra question. */
function extraQuestions(tasks: readonly AgentTaskJevCandidate[]): Record<string, unknown> {
  if (tasks.length === 0) return {};
  const questions: Record<string, unknown> = {};
  for (const task of tasks) {
    questions[jevRelationQuestion(task.number)] = {
      type: 'choice',
      instructions: `How does the new message relate to task #${task.number}: ${clip(task.goal, CRITERION_MAX)}? Read the message triggers of the task (chats and senders) and the Agent messages in the recent messages.`,
      criteria: {
        reply: 'The message replies to the Agent about this task, or answers an open question of this task.',
        info: 'The message is not a reply, but it gives useful information for this task.',
        forgot: 'The sender is a person that this task waits for, the sender is active in this chat, and the message shows that the sender has moved on from the open question of this task or has forgotten it.',
        unrelated: 'None of the other choices fits.',
      },
    };
  }
  questions[JEV_MOMENT_QUESTION] = {
    type: 'choice',
    instructions: 'Is now a good moment for the Agent to speak in this chat? Read the recent messages, the people who write, and the time.',
    criteria: {
      good: 'A natural moment for the Agent to speak in this chat now: the topic paused or ended, the waited person has a free moment, the Agent does not interrupt an active exchange between other people, and the time of day fits the chat.',
      bad: 'Speaking now would interrupt an active exchange or be out of place.',
    },
  };
  return questions;
}

const probabilityOf = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;

/** The probability of one option: from `probabilities`, else the confidence when the choice names the option, else null. */
export function optionProbability(choice: Record<string, unknown>, option: string): number | null {
  const probabilities = isRecord(choice['probabilities']) ? choice['probabilities'] : null;
  const fromList = probabilityOf(probabilities?.[option]);
  if (fromList !== null) return fromList;
  return choice['choice'] === option ? probabilityOf(choice['confidence']) : null;
}

/** The extra answers. A missing or invalid answer is left out (no action follows from it). Null when nothing is valid. */
function interpretExtras(answer: unknown, tasks: readonly AgentTaskJevCandidate[]): JevExtras | null {
  if (tasks.length === 0) return null;
  const answers = isRecord(answer) && isRecord(answer['answers']) ? answer['answers'] : null;
  if (!answers) return null;
  const relations: JevRelation[] = [];
  for (const task of tasks) {
    const choice = answers[jevRelationQuestion(task.number)];
    if (!isRecord(choice) || typeof choice['choice'] !== 'string' || !(RELATION_OPTIONS as readonly string[]).includes(choice['choice'])) continue;
    relations.push({ taskId: task.taskId, top: choice['choice'] as JevRelationChoice, reply: optionProbability(choice, 'reply') ?? 0,
      info: optionProbability(choice, 'info') ?? 0, forgot: optionProbability(choice, 'forgot') ?? 0 });
  }
  let moment: JevExtras['moment'] = null;
  const momentChoice = answers[JEV_MOMENT_QUESTION];
  if (isRecord(momentChoice) && (momentChoice['choice'] === 'good' || momentChoice['choice'] === 'bad')) {
    const good = momentChoice['choice'] === 'good';
    const probability = optionProbability(momentChoice, 'good') ?? (optionProbability(momentChoice, 'bad') !== null ? 1 - optionProbability(momentChoice, 'bad')! : (good ? 1 : 0));
    moment = { good, probability };
  }
  return relations.length > 0 || moment ? { relations, moment } : null;
}

/** Cuts the long free text parts of one task entry so that it stays near TASK_TEXT_MAX characters. */
function shrinkTask(entry: Record<string, unknown>): Record<string, unknown> {
  const share = Math.floor(TASK_TEXT_MAX / 4);
  const cut = (value: unknown): unknown => typeof value === 'string' ? clip(value, share) : value;
  const notebook = Array.isArray(entry['notebook']) ? (entry['notebook'] as string[]).map((line) => clip(line, 100)).slice(0, NOTEBOOK_ENTRIES) : undefined;
  const triggers = Array.isArray(entry['message_triggers']) ? (entry['message_triggers'] as Array<Record<string, unknown>>).slice(0, 5).map((trigger) => ({
    ...trigger, ...(trigger['note'] ? { note: clip(String(trigger['note']), 200) } : {}),
    ...(Array.isArray(trigger['chats']) ? { chats: (trigger['chats'] as string[]).slice(0, 5) } : {}),
    ...(Array.isArray(trigger['senders']) ? { senders: (trigger['senders'] as string[]).slice(0, 5) } : {}) })) : [];
  return { option: entry['option'], goal: cut(entry['goal']), ...(entry['stage_note'] ? { stage_note: cut(entry['stage_note']) } : {}),
    ...(notebook ? { notebook: notebook.slice(0, 5) } : {}), message_triggers: triggers };
}

/** The decision: the task with the highest probability, when it is at least 0.5. Anything else that is not a valid answer is an error. */
function interpretAnswer(answer: unknown, candidates: readonly AgentTaskJevCandidate[]): JevJudgeResult {
  const choice = isRecord(answer) && isRecord(answer['answers']) ? answer['answers']['which_task'] : undefined;
  if (!isRecord(choice) || typeof choice['choice'] !== 'string') return { kind: 'unavailable', code: 'jev_bad_response' };
  const probabilities = isRecord(choice['probabilities']) ? choice['probabilities'] : null;
  const confidence = typeof choice['confidence'] === 'number' && Number.isFinite(choice['confidence']) ? choice['confidence'] : null;
  let best: { task: AgentTaskJevCandidate; probability: number } | null = null;
  for (const task of candidates) {
    const option = jevTaskOption(task.number);
    const value = probabilities?.[option];
    const probability = typeof value === 'number' && Number.isFinite(value) ? value : choice['choice'] === option && confidence !== null ? confidence : null;
    if (probability !== null && (best === null || probability > best.probability)) best = { task, probability };
  }
  if (best === null) {
    // No task has a probability: a valid answer must then name none.
    return choice['choice'] === 'none' ? { kind: 'none', probability: 0 } : { kind: 'unavailable', code: 'jev_bad_response' };
  }
  return best.probability >= JEV_TASK_THRESHOLD
    ? { kind: 'task', taskId: best.task.taskId, probability: best.probability, confidence: confidence ?? best.probability }
    : { kind: 'none', probability: best.probability };
}
