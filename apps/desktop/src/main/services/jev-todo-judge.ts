import { DEFAULT_TODO_JUDGE_SETTINGS, TODO_CRITERIA_NOT_TODO_DEFAULT, TODO_CRITERIA_TODO_DEFAULT, TODO_JUDGE_THRESHOLDS, type TodoJudgeSettings } from '@line-agent/contracts';
import type { TodoJudgeContext, TodoJudgeMessage } from '@line-agent/database';
import { formatTaipei } from './agent-schedule-prompt.js';
import type { JevSettings } from './jev-settings.js';
import { JEV_MODEL, JevFailure, inputTokensOf, isRecord, optionProbability, postJev } from './jev-task-judge.js';
import type { JevUsageTracker } from './jev-usage.js';

/** The todo is true when the probability of `todo` is at least this value (strictness `normal`). */
export const JEV_TODO_THRESHOLD = TODO_JUDGE_THRESHOLDS.normal;
/** Each message text in the request is cut to this many characters (same limit as the CLI todo judge). */
export const JEV_TODO_MESSAGE_CHARS_MAX = 300;
const DIAGNOSTIC_INTERVAL_MS = 600_000;

export const JEV_TODO_QUESTION = 'is_todo';
export const JEV_TODO_INSTRUCTIONS = 'The state has one candidate LINE message of a group chat, the recent messages before it, and sometimes the Primary Admin message that it replies to. '
  + 'The candidate message mentions the Primary Admin, replies to the Primary Admin, or has a keyword that the Primary Admin chose. Decide if the candidate message needs the Primary Admin to act, so that it becomes a todo of the Primary Admin. '
  + 'Judge only the candidate message. The recent messages are context to understand it.';
/** The default criteria. The user can change them (TodoJudgeSettings). */
export const JEV_TODO_CRITERIA = {
  todo: TODO_CRITERIA_TODO_DEFAULT,
  not_todo: TODO_CRITERIA_NOT_TODO_DEFAULT,
} as const;

/** `decided`: Jev gave a valid answer. `unavailable`: the caller must use the next judge. */
export type JevTodoResult =
  | { kind: 'decided'; todo: boolean; probability: number; reason: string }
  | { kind: 'unavailable'; code: string };

export interface JevTodoJudgeOptions {
  settings: Pick<JevSettings, 'read'>;
  /** The same usage record as the task judge: one daily count for both. */
  usage: Pick<JevUsageTracker, 'snapshot' | 'recordCall' | 'recordFailure'>;
  /** Global fetch by default. A test passes its own. */
  fetch?: typeof fetch;
  now?: () => Date;
  /** One safe code (no text). Called at most once per code in 10 minutes. */
  onUnavailable?: (code: string) => void;
}

const cut = (text: string): string => text.length > JEV_TODO_MESSAGE_CHARS_MAX ? `${text.slice(0, JEV_TODO_MESSAGE_CHARS_MAX)}...` : text;
const view = (message: TodoJudgeMessage): Record<string, string> => ({
  time: `${formatTaipei(message.occurredAt)} (Asia/Taipei)`,
  sender: message.senderName ?? (message.senderId ? `member ${message.senderId.slice(-4)}` : 'unknown'),
  text: cut(message.text) });

/** The exact request body of the todo question. */
export function buildJevTodoRequest(context: TodoJudgeContext, settings: Pick<TodoJudgeSettings, 'criteriaTodo' | 'criteriaNotTodo'> = DEFAULT_TODO_JUDGE_SETTINGS): Record<string, unknown> {
  return {
    model: JEV_MODEL,
    state: {
      recent_messages: context.before.map(view),
      ...(context.quoted ? { replies_to: view(context.quoted) } : {}),
      message: view(context.candidate),
    },
    questions: { [JEV_TODO_QUESTION]: { type: 'choice', instructions: JEV_TODO_INSTRUCTIONS, criteria: { todo: settings.criteriaTodo, not_todo: settings.criteriaNotTodo } } },
  };
}

/** The decision from the answer. A missing or invalid answer is `jev_bad_response`. */
export function interpretJevTodoAnswer(answer: unknown, threshold: number = JEV_TODO_THRESHOLD): JevTodoResult {
  const choice = isRecord(answer) && isRecord(answer['answers']) ? answer['answers'][JEV_TODO_QUESTION] : undefined;
  if (!isRecord(choice) || (choice['choice'] !== 'todo' && choice['choice'] !== 'not_todo')) return { kind: 'unavailable', code: 'jev_bad_response' };
  const todoProbability = optionProbability(choice, 'todo');
  const notTodoProbability = optionProbability(choice, 'not_todo');
  const probability = todoProbability ?? (notTodoProbability !== null ? 1 - notTodoProbability : null);
  if (probability === null) return { kind: 'unavailable', code: 'jev_bad_response' };
  return { kind: 'decided', todo: probability >= threshold, probability, reason: `Jev ${Math.round(probability * 100)}%` };
}

/** Asks the Jev judge if one todo candidate is a todo. Never throws. It uses the settings, the daily limit and the usage count of the task judge. */
export class JevTodoJudge {
  private readonly reported = new Map<string, number>();

  constructor(private readonly options: JevTodoJudgeOptions) {}

  async judge(context: TodoJudgeContext, settings: Pick<TodoJudgeSettings, 'criteriaTodo' | 'criteriaNotTodo' | 'strictness'> = DEFAULT_TODO_JUDGE_SETTINGS): Promise<JevTodoResult> {
    let result: JevTodoResult;
    try { result = await this.decide(context, settings); } catch { result = { kind: 'unavailable', code: 'jev_internal' }; }
    if (result.kind === 'unavailable') this.noteUnavailable(result.code);
    return result;
  }

  private noteUnavailable(code: string): void {
    if (code === 'jev_not_configured') return;
    void this.options.usage.recordFailure(code);
    const nowMs = (this.options.now?.() ?? new Date()).getTime();
    const last = this.reported.get(code);
    if (last !== undefined && nowMs - last < DIAGNOSTIC_INTERVAL_MS) return;
    this.reported.set(code, nowMs);
    try { this.options.onUnavailable?.(code); } catch { /* A diagnostic never changes the decision. */ }
  }

  private async decide(context: TodoJudgeContext, settings: Pick<TodoJudgeSettings, 'criteriaTodo' | 'criteriaNotTodo' | 'strictness'>): Promise<JevTodoResult> {
    let credentials: { enabled: boolean; apiKey: string | null; dailyLimit: number | null };
    try { credentials = await this.options.settings.read(); } catch { return { kind: 'unavailable', code: 'jev_not_configured' }; }
    if (!credentials.enabled || !credentials.apiKey) return { kind: 'unavailable', code: 'jev_not_configured' };
    if (credentials.dailyLimit !== null && (await this.options.usage.snapshot()).dayCalls >= credentials.dailyLimit) return { kind: 'unavailable', code: 'jev_daily_limit' };
    try {
      const answer = await postJev(this.options.fetch, credentials.apiKey, buildJevTodoRequest(context, settings));
      void this.options.usage.recordCall(inputTokensOf(answer));
      return interpretJevTodoAnswer(answer, TODO_JUDGE_THRESHOLDS[settings.strictness]);
    } catch (error) {
      return { kind: 'unavailable', code: error instanceof JevFailure ? error.jevCode : 'jev_network' };
    }
  }
}
