import type { AgentTaskJevCandidate, AgentTaskJevMessageContext, AgentTaskJevMessageInput, AgentTaskJevMessageView } from '@line-agent/database';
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

export type JevJudgeResult =
  | { kind: 'task'; taskId: string; probability: number; confidence: number }
  | { kind: 'none'; probability: number }
  | { kind: 'unavailable'; code: string };

/** The reads of the judge. AgentTaskRepository implements them. */
export interface JevJudgeStore {
  listJevCandidates(): Promise<AgentTaskJevCandidate[]>;
  jevMessageContext(input: AgentTaskJevMessageInput): Promise<AgentTaskJevMessageContext>;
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
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** `usage.input_tokens` of the Jev answer. 0 when it is missing or not a whole number. */
const inputTokensOf = (answer: unknown): number => {
  const usage = isRecord(answer) ? answer['usage'] : undefined;
  const tokens = isRecord(usage) ? usage['input_tokens'] : undefined;
  return typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : 0;
};
const localTime = (date: Date): string => `${formatTaipei(date)} (Asia/Taipei)`;

class JevFailure extends Error {
  constructor(readonly jevCode: string) { super(jevCode); this.name = 'JevFailure'; }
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
    const body = buildJevRequest(message, context, candidates);
    // No limit (null) never stops a call. The count of the Asia/Taipei day is in the stored usage record, so it survives a restart.
    if (credentials.dailyLimit !== null && (await this.options.usage.snapshot()).dayCalls >= credentials.dailyLimit) return { kind: 'unavailable', code: 'jev_daily_limit' };
    try {
      const answer = await this.post(credentials.apiKey, body);
      void this.options.usage.recordCall(inputTokensOf(answer));
      return interpretAnswer(answer, candidates);
    } catch (error) {
      return { kind: 'unavailable', code: error instanceof JevFailure ? error.jevCode : 'jev_network' };
    }
  }

  /** One request. The key goes only into the Authorization header. A failure carries a code and nothing else. */
  private async post(apiKey: string, body: unknown): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), JEV_TIMEOUT_MS);
    try {
      let response: Response;
      try {
        response = await (this.options.fetch ?? fetch)(JEV_ENDPOINT, { method: 'POST', signal: controller.signal,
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
}

/** The task options in the request are `task<number>`. */
export const jevTaskOption = (number: number): string => `task${number}`;

const viewLine = (view: AgentTaskJevMessageView): Record<string, string> => ({
  time: localTime(view.at), sender: view.isAgent ? 'Agent' : view.senderName || 'unknown', text: clip(view.text, MESSAGE_TEXT_MAX) });

/** The exact request body of the Jev call. */
export function buildJevRequest(message: JevJudgeMessage, context: AgentTaskJevMessageContext, candidates: readonly AgentTaskJevCandidate[]): Record<string, unknown> {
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
    questions: { which_task: { type: 'choice', instructions: JEV_INSTRUCTIONS, criteria } },
  };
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
