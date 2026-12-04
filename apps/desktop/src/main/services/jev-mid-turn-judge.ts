import type { JevSettings } from './jev-settings.js';
import { JEV_MODEL, JevFailure, inputTokensOf, isRecord, optionProbability, postJev } from './jev-task-judge.js';
import { JEV_TURN_MESSAGE_CHARS_MAX } from './jev-turn-judge.js';
import type { JevUsageTracker } from './jev-usage.js';

/** The verdicts of the mid-turn question. */
export const JEV_MID_TURN_OPTIONS = ['supplement', 'redirect', 'stop', 'new_topic', 'ack'] as const;
export type JevMidTurnVerdict = typeof JEV_MID_TURN_OPTIONS[number];
/** Every text in the request is cut to this many characters (the same limit as the turn judge). */
export const JEV_MID_TURN_TEXT_CHARS_MAX = JEV_TURN_MESSAGE_CHARS_MAX;
/** Each list in the request keeps at most this many entries. */
export const JEV_MID_TURN_LIST_MAX = 20;

export const JEV_MID_TURN_QUESTION = 'mid_turn_relation';
export const JEV_MID_TURN_INSTRUCTIONS = 'The state has one turn of the Agent in one direct LINE chat: turn_messages are the messages of the person that started this turn, '
  + 'plan_items are the steps of the Agent with their status, sent_segments are the parts of the answer that the Agent already sent, '
  + 'and new_messages are the messages that the person sent while the Agent works. '
  + 'Decide how the new messages relate to this turn. Judge the new messages as one group.';
export const JEV_MID_TURN_CRITERIA = {
  supplement: 'The new messages add information or one more request to the same work, and the Agent can do it together with the current work.',
  redirect: 'The new messages change the goal or correct the current work, so the Agent must make a new plan.',
  stop: 'The new messages tell the Agent to stop or cancel the current work.',
  new_topic: 'The new messages start a different subject that does not belong to the current work.',
  ack: 'The new messages only agree or react (for example "ok", a thumbs up, or a sticker) and need no action.',
} as const;

/** The probability of the redirect verdict at or above which the action is REPLAN. */
export const JEV_MID_TURN_REDIRECT_MIN = 0.6;
/** The probability of the stop verdict at or above which the action is CANCEL. */
export const JEV_MID_TURN_STOP_MIN = 0.7;

export interface JevMidTurnMessage { kind: string; text: string }
export interface JevMidTurnPlanItem { text: string; status: string }
export interface JevMidTurnInput {
  turnMessages: readonly JevMidTurnMessage[];
  planItems: readonly JevMidTurnPlanItem[];
  sentSegments: readonly string[];
  newMessages: readonly JevMidTurnMessage[];
  /** The caller aborts it to drop a late answer. An aborted call gives `unavailable` with code `jev_aborted`. */
  signal?: AbortSignal;
}

/** `verdict`: Jev gave a valid answer. `unavailable`: the caller must queue the messages. */
export type JevMidTurnResult =
  | { kind: 'verdict'; verdict: JevMidTurnVerdict; probability: number | null }
  | { kind: 'unavailable'; code: string };

export type JevMidTurnAction = 'INSERT' | 'REPLAN' | 'CANCEL' | 'QUEUE' | 'IGNORE';

export interface JevMidTurnJudgeOptions {
  settings: Pick<JevSettings, 'read'>;
  /** The same usage record as the other Jev judges: one daily count for all. */
  usage: Pick<JevUsageTracker, 'snapshot' | 'recordCall' | 'recordFailure'>;
  /** Global fetch by default. A test passes its own. */
  fetch?: typeof fetch;
}

const cut = (text: string): string => text.length > JEV_MID_TURN_TEXT_CHARS_MAX ? `${text.slice(0, JEV_MID_TURN_TEXT_CHARS_MAX)}...` : text;
const last = <T>(items: readonly T[]): T[] => items.slice(-JEV_MID_TURN_LIST_MAX);
const messageView = (message: JevMidTurnMessage): Record<string, string> => ({ ...(message.kind !== 'text' ? { type: message.kind } : {}), text: cut(message.text) });

/** The exact request body of the mid-turn question. */
export function buildJevMidTurnRequest(input: Omit<JevMidTurnInput, 'signal'>): Record<string, unknown> {
  return {
    model: JEV_MODEL,
    state: {
      turn_messages: last(input.turnMessages).map(messageView),
      plan_items: input.planItems.slice(0, JEV_MID_TURN_LIST_MAX * 2).map((item) => ({ text: cut(item.text), status: item.status })),
      sent_segments: last(input.sentSegments).map(cut),
      new_messages: last(input.newMessages).map(messageView),
    },
    questions: { [JEV_MID_TURN_QUESTION]: { type: 'choice', instructions: JEV_MID_TURN_INSTRUCTIONS, criteria: { ...JEV_MID_TURN_CRITERIA } } },
  };
}

/** The verdict with the highest probability. Without probabilities the `choice` decides. A missing or invalid answer is `jev_bad_response`. */
export function interpretJevMidTurnAnswer(answer: unknown): JevMidTurnResult {
  const choice = isRecord(answer) && isRecord(answer['answers']) ? answer['answers'][JEV_MID_TURN_QUESTION] : undefined;
  const named = isRecord(choice) ? JEV_MID_TURN_OPTIONS.find((option) => option === choice['choice']) : undefined;
  if (!isRecord(choice) || named === undefined) return { kind: 'unavailable', code: 'jev_bad_response' };
  let best: JevMidTurnVerdict = named;
  let bestProbability = optionProbability(choice, named);
  for (const option of JEV_MID_TURN_OPTIONS) {
    const probability = optionProbability(choice, option);
    if (probability !== null && (bestProbability === null || probability > bestProbability)) { best = option; bestProbability = probability; }
  }
  return { kind: 'verdict', verdict: best, probability: bestProbability };
}

/** The only place of the thresholds. A low or missing probability and an unavailable judge give QUEUE. */
export function decideMidTurnAction(result: JevMidTurnResult): JevMidTurnAction {
  if (result.kind !== 'verdict') return 'QUEUE';
  const p = result.probability;
  switch (result.verdict) {
    case 'supplement': return 'INSERT';
    case 'redirect': return p !== null && p >= JEV_MID_TURN_REDIRECT_MIN ? 'REPLAN' : 'QUEUE';
    case 'stop': return p !== null && p >= JEV_MID_TURN_STOP_MIN ? 'CANCEL' : 'QUEUE';
    case 'ack': return 'IGNORE';
    default: return 'QUEUE';
  }
}

const ABORTED: JevMidTurnResult = { kind: 'unavailable', code: 'jev_aborted' };

/** Asks the Jev judge how new messages relate to the running turn. Never throws. It uses the settings, the daily limit and the usage count of the other Jev judges. */
export class JevMidTurnJudge {
  constructor(private readonly options: JevMidTurnJudgeOptions) {}

  async judge(input: JevMidTurnInput): Promise<JevMidTurnResult> {
    try {
      if (input.signal?.aborted) return ABORTED;
      const result = await this.decide(input);
      if (input.signal?.aborted) return ABORTED;
      if (result.kind === 'unavailable' && result.code !== 'jev_not_configured') void Promise.resolve(this.options.usage.recordFailure(result.code)).catch(() => undefined);
      return result;
    } catch { return { kind: 'unavailable', code: 'jev_internal' }; }
  }

  private async decide(input: JevMidTurnInput): Promise<JevMidTurnResult> {
    let credentials: { enabled: boolean; apiKey: string | null; dailyLimit: number | null };
    try { credentials = await this.options.settings.read(); } catch { return { kind: 'unavailable', code: 'jev_not_configured' }; }
    if (!credentials.enabled || !credentials.apiKey) return { kind: 'unavailable', code: 'jev_not_configured' };
    if (credentials.dailyLimit !== null && (await this.options.usage.snapshot()).dayCalls >= credentials.dailyLimit) return { kind: 'unavailable', code: 'jev_daily_limit' };
    const signal = input.signal;
    if (signal?.aborted) return ABORTED;
    const base = this.options.fetch ?? fetch;
    // The caller's signal also cancels the request itself.
    const linked: typeof fetch = (url, init) => {
      if (!signal) return base(url, init);
      const controller = new AbortController();
      const abort = (): void => controller.abort();
      if (signal.aborted) abort();
      signal.addEventListener('abort', abort, { once: true });
      init?.signal?.addEventListener('abort', abort, { once: true });
      return base(url, { ...init, signal: controller.signal }).finally(() => signal.removeEventListener('abort', abort));
    };
    try {
      const answer = await postJev(linked, credentials.apiKey, buildJevMidTurnRequest(input));
      void Promise.resolve(this.options.usage.recordCall(inputTokensOf(answer))).catch(() => undefined);
      return interpretJevMidTurnAnswer(answer);
    } catch (error) {
      if (signal?.aborted) return ABORTED;
      return { kind: 'unavailable', code: error instanceof JevFailure ? error.jevCode : 'jev_network' };
    }
  }
}
