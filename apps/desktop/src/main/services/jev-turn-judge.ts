import { formatTaipei } from './agent-schedule-prompt.js';
import type { JevSettings } from './jev-settings.js';
import { JEV_MODEL, JevFailure, inputTokensOf, isRecord, optionProbability, postJev } from './jev-task-judge.js';
import type { JevUsageTracker } from './jev-usage.js';

/** The options of the turn question. */
export const JEV_TURN_OPTIONS = ['complete', 'more_coming', 'stalled'] as const;
export type JevTurnOption = typeof JEV_TURN_OPTIONS[number];
/** Each message text in the request is cut to this many characters. */
export const JEV_TURN_MESSAGE_CHARS_MAX = 300;
const DIAGNOSTIC_INTERVAL_MS = 600_000;

export const JEV_TURN_QUESTION = 'turn_complete';
export const JEV_TURN_INSTRUCTIONS = 'The state has the recent messages of one direct LINE chat between one person and the Agent. The last messages come from the person. '
  + 'Decide if the person has finished this turn, so that the Agent can answer now. Judge the last messages of the person as one turn. '
  + 'The state has silence_seconds: the seconds since the last message of the person. A long silence makes complete more likely. '
  + 'When the silence is long and the last messages stay unfinished, choose stalled and not more_coming.';
export const JEV_TURN_CRITERIA = {
  complete: 'The Agent can answer now with what the person said: the last messages hold a full request, a question, or a statement that needs an answer now. A long silence after the last message makes this more likely.',
  more_coming: 'The person will send more: for example a file or an image without an instruction yet, a sentence that is not finished, or a word such as "wait" or "also".',
  stalled: 'The person stopped and has been silent, but the last messages are not finished (for example a list that stops, a sentence that is cut). The Agent should answer now: answer the clear parts and ask in one short line for the missing part.',
} as const;

/** One message of the recent chat. `sender` is the display name, or `Agent` for the Agent. */
export interface JevTurnMessage { occurredAt: Date; sender: string; kind: string; text: string }

/** `decided`: Jev gave a valid answer. `unavailable`: the caller must use the fixed quiet window. */
export type JevTurnResult =
  | { kind: 'decided'; verdict: JevTurnOption; probability: number | null }
  | { kind: 'unavailable'; code: string };

export interface JevTurnJudgeOptions {
  settings: Pick<JevSettings, 'read'>;
  /** The same usage record as the other Jev judges: one daily count for all. */
  usage: Pick<JevUsageTracker, 'snapshot' | 'recordCall' | 'recordFailure'>;
  /** Global fetch by default. A test passes its own. */
  fetch?: typeof fetch;
  now?: () => Date;
  /** One safe code (no text). Called at most once per code in 10 minutes. */
  onUnavailable?: (code: string) => void;
}

const cut = (text: string): string => text.length > JEV_TURN_MESSAGE_CHARS_MAX ? `${text.slice(0, JEV_TURN_MESSAGE_CHARS_MAX)}...` : text;
const view = (message: JevTurnMessage): Record<string, string> => ({
  time: `${formatTaipei(message.occurredAt)} (Asia/Taipei)`,
  sender: message.sender || 'unknown',
  ...(message.kind !== 'text' ? { type: message.kind } : {}),
  text: cut(message.text) });

/** The exact request body of the turn question. */
export function buildJevTurnRequest(messages: readonly JevTurnMessage[], silenceSeconds = 0): Record<string, unknown> {
  return {
    model: JEV_MODEL,
    state: { recent_messages: messages.map(view), silence_seconds: Math.max(0, Math.round(silenceSeconds)) },
    questions: { [JEV_TURN_QUESTION]: { type: 'choice', instructions: JEV_TURN_INSTRUCTIONS, criteria: { ...JEV_TURN_CRITERIA } } },
  };
}

/**
 * The decision from the answer: the option with the highest probability. Without probabilities the `choice` decides.
 * A missing or invalid answer is `jev_bad_response`.
 */
export function interpretJevTurnAnswer(answer: unknown): JevTurnResult {
  const choice = isRecord(answer) && isRecord(answer['answers']) ? answer['answers'][JEV_TURN_QUESTION] : undefined;
  const named = isRecord(choice) ? JEV_TURN_OPTIONS.find((option) => option === choice['choice']) : undefined;
  if (!isRecord(choice) || named === undefined) return { kind: 'unavailable', code: 'jev_bad_response' };
  let best: JevTurnOption = named;
  let bestProbability = optionProbability(choice, named);
  for (const option of JEV_TURN_OPTIONS) {
    const probability = optionProbability(choice, option);
    if (probability !== null && (bestProbability === null || probability > bestProbability)) { best = option; bestProbability = probability; }
  }
  return { kind: 'decided', verdict: best, probability: bestProbability };
}

/** Asks the Jev judge if the person finished the turn. Never throws. It uses the settings, the daily limit and the usage count of the other Jev judges. */
export class JevTurnJudge {
  private readonly reported = new Map<string, number>();

  constructor(private readonly options: JevTurnJudgeOptions) {}

  async judge(messages: readonly JevTurnMessage[], silenceSeconds = 0): Promise<JevTurnResult> {
    let result: JevTurnResult;
    try { result = await this.decide(messages, silenceSeconds); } catch { result = { kind: 'unavailable', code: 'jev_internal' }; }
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

  private async decide(messages: readonly JevTurnMessage[], silenceSeconds: number): Promise<JevTurnResult> {
    let credentials: { enabled: boolean; apiKey: string | null; dailyLimit: number | null };
    try { credentials = await this.options.settings.read(); } catch { return { kind: 'unavailable', code: 'jev_not_configured' }; }
    if (!credentials.enabled || !credentials.apiKey) return { kind: 'unavailable', code: 'jev_not_configured' };
    if (credentials.dailyLimit !== null && (await this.options.usage.snapshot()).dayCalls >= credentials.dailyLimit) return { kind: 'unavailable', code: 'jev_daily_limit' };
    try {
      const answer = await postJev(this.options.fetch, credentials.apiKey, buildJevTurnRequest(messages, silenceSeconds));
      void this.options.usage.recordCall(inputTokensOf(answer));
      return interpretJevTurnAnswer(answer);
    } catch (error) {
      return { kind: 'unavailable', code: error instanceof JevFailure ? error.jevCode : 'jev_network' };
    }
  }
}
