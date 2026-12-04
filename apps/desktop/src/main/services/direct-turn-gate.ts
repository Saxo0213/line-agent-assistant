import type { WritableConversationKey } from '@line-agent/contracts';

/**
 * Quiet window of a direct chat when Jev is unavailable: the turn starts when no new message came for this long.
 * The gate picks one value for each message, uniform between these bounds.
 */
export const TURN_QUIET_MIN_MS = 3_000;
export const TURN_QUIET_MAX_MS = 5_000;
/** The same window when the last message is a file, an image, audio or video. */
export const TURN_MEDIA_QUIET_MS = 45_000;
/** The longest hold of one turn, counted from its first held message. */
export const TURN_MAX_WAIT_MS = 60_000;
/** After `more_coming`, the gate asks again after a random delay between these bounds (uniform). */
export const TURN_RECHECK_MIN_MS = 8_000;
export const TURN_RECHECK_MAX_MS = 15_000;

/** Message kinds that usually come before an instruction. */
const MEDIA_KINDS: ReadonlySet<string> = new Set(['image', 'video', 'audio', 'file']);
export const isMediaKind = (kind: string): boolean => MEDIA_KINDS.has(kind);

/**
 * `complete`: start now. `more_coming`: wait. `unavailable`: use the fixed quiet window.
 * `stalled`: the person is silent and the messages are not finished. At a recheck the turn starts now with the mark `stalled`; at the first question it is `more_coming`.
 */
export type TurnVerdict = 'complete' | 'more_coming' | 'stalled' | 'unavailable';

/** A verdict with its probability (null when the judge gave none). The judge can return the bare verdict too. */
export interface TurnJudgment { verdict: TurnVerdict; probability: number | null }

/** One message of a held turn. `hasJob` is true when a chat job of this message waits in the queue. */
export interface TurnMessage { messageId: string; kind: string; hasJob: boolean }

export interface DirectTurnGateControl {
  /** A message of a direct chat came. The queued jobs of the chat stay held until the person finished the turn. */
  submit(key: WritableConversationKey, message: TurnMessage): void;
  /** Ends the hold of the chat now (a slash command is never held). */
  flush(key: WritableConversationKey): void;
}

/** What the gate tells the judge. `silenceSeconds` is the time since the last message of the person. `recheck` is true for a question that no new message caused. */
export interface TurnJudgeContext { silenceSeconds: number; recheck: boolean }

export interface DirectTurnGateOptions {
  /** Random function in [0, 1) for the quiet window and the recheck delay. `Math.random` by default. */
  random?: () => number;
}

export interface DirectTurnGateDeps {
  /** Asks if the person finished the turn, with the recent messages of the chat (all held messages included) and the silence time. Never throws. */
  judge(key: WritableConversationKey, context: TurnJudgeContext): Promise<TurnVerdict | TurnJudgment>;
  /** Holds the start of the queued jobs of the chat. One `release` follows each `hold`. */
  hold(key: WritableConversationKey): void;
  /** Ends the hold. `foldQueued` is true when the queued jobs of the turn must run as one job. `stalled` is true when the person stopped in the middle (the job gets one system line). `turnMessageIds` are the held messages that have no job, in message order. */
  release(key: WritableConversationKey, options: { foldQueued: boolean; stalled?: boolean; turnMessageIds?: readonly string[] }): void;
  /** One line per verdict for the main-process log. It has no message text, no MID and no chat id. */
  log?(line: string): void;
  /** Called (before `release`) with the messages of the turn that ended. It must be quick: it runs before the jobs start. */
  onTurn?(key: WritableConversationKey, messages: readonly TurnMessage[]): void;
  /** Called with an error of `judge` or `onTurn`. The gate goes on. */
  onError?(error: unknown): void;
}

interface TurnState {
  key: WritableConversationKey;
  messages: TurnMessage[];
  firstAt: number;
  /** The last verdict that was not discarded; cleared by a new message. */
  lastVerdict: TurnVerdict | undefined;
  lastAt: number;
  lastMedia: boolean;
  /** The quiet window of the last text message. It is picked when the message comes, so a recheck does not pick a new one. */
  quietMs: number;
  asking: boolean;
  /** A message came while the question was open: the answer is old and the turn is asked again. */
  dirty: boolean;
  quietTimer: ReturnType<typeof setTimeout> | undefined;
  recheckTimer: ReturnType<typeof setTimeout> | undefined;
  maxTimer: ReturnType<typeof setTimeout> | undefined;
  released: boolean;
}

const keyText = (key: WritableConversationKey): string => JSON.stringify([key.accountId, key.chatType, key.chatId]);

/**
 * Turn gate of the direct chat. Before a chat job of a direct chat starts, the gate decides that the person finished the turn.
 * The first message holds the queue of the chat. Each new message of the chat joins the same turn and the turn is asked again.
 * The held state is in memory: a restart drops it and the queued jobs start as they did before.
 */
export class DirectTurnGate implements DirectTurnGateControl {
  private readonly turns = new Map<string, TurnState>();

  private readonly random: () => number;

  constructor(private readonly deps: DirectTurnGateDeps, options: DirectTurnGateOptions = {}) {
    this.random = options.random ?? Math.random;
  }

  /** True while the chat has a held turn. */
  isHeld(key: WritableConversationKey): boolean { return this.turns.has(keyText(key)); }

  submit(key: WritableConversationKey, message: TurnMessage): void {
    const id = keyText(key);
    let turn = this.turns.get(id);
    if (!turn) {
      turn = { key, messages: [], firstAt: Date.now(), lastVerdict: undefined, lastAt: Date.now(), lastMedia: false, quietMs: TURN_QUIET_MIN_MS, asking: false, dirty: false, quietTimer: undefined, recheckTimer: undefined, maxTimer: undefined, released: false };
      this.turns.set(id, turn);
      this.deps.hold(key);
      const created = turn;
      // At the maximum, a person who stopped in the middle (the last verdict was more_coming or stalled) gets an answer with the mark.
      created.maxTimer = setTimeout(() => this.finish(created, true, created.lastVerdict === 'more_coming' || created.lastVerdict === 'stalled'), TURN_MAX_WAIT_MS);
      created.maxTimer.unref?.();
    }
    turn.messages.push(message);
    turn.lastAt = Date.now();
    turn.lastMedia = isMediaKind(message.kind);
    turn.quietMs = TURN_QUIET_MIN_MS + this.random() * (TURN_QUIET_MAX_MS - TURN_QUIET_MIN_MS);
    turn.lastVerdict = undefined;
    if (turn.quietTimer) { clearTimeout(turn.quietTimer); turn.quietTimer = undefined; }
    if (turn.recheckTimer) { clearTimeout(turn.recheckTimer); turn.recheckTimer = undefined; }
    this.ask(turn, false);
  }

  flush(key: WritableConversationKey): void {
    const turn = this.turns.get(keyText(key));
    if (turn) this.finish(turn, false, false);
  }

  /** Ends all holds without a release (the app closes). */
  dispose(): void {
    for (const turn of this.turns.values()) {
      turn.released = true;
      if (turn.quietTimer) clearTimeout(turn.quietTimer);
      if (turn.recheckTimer) clearTimeout(turn.recheckTimer);
      if (turn.maxTimer) clearTimeout(turn.maxTimer);
    }
    this.turns.clear();
  }

  private ask(turn: TurnState, recheck: boolean): void {
    if (turn.released) return;
    if (turn.asking) { turn.dirty = true; return; }
    turn.asking = true;
    turn.dirty = false;
    const context: TurnJudgeContext = { silenceSeconds: Math.max(0, Math.round((Date.now() - turn.lastAt) / 1000)), recheck };
    void this.deps.judge(turn.key, context).catch((error: unknown) => { this.report(error); return 'unavailable' as TurnVerdict; }).then((judged) => {
      turn.asking = false;
      if (turn.released) return;
      if (turn.dirty) { this.ask(turn, false); return; }
      const judgment: TurnJudgment = typeof judged === 'string' ? { verdict: judged, probability: null } : judged;
      // The first question of a turn never uses `stalled`: the person may still type.
      const verdict: TurnVerdict = judgment.verdict === 'stalled' && !recheck ? 'more_coming' : judgment.verdict;
      turn.lastVerdict = verdict;
      const record = (action: string): void => this.record(turn, judgment, context, action);
      if (verdict === 'complete') { record('release'); this.finish(turn, true, false); return; }
      if (verdict === 'stalled') { record('release_stalled'); this.finish(turn, true, true); return; }
      if (verdict === 'unavailable') {
        // A recheck means the person was silent for at least the minimum delay: start now.
        if (recheck) { record('release'); this.finish(turn, true, false); return; }
        record('quiet_window');
        const wait = (turn.lastMedia ? TURN_MEDIA_QUIET_MS : turn.quietMs) - (Date.now() - turn.lastAt);
        turn.quietTimer = setTimeout(() => this.finish(turn, true, false), Math.max(0, wait));
        turn.quietTimer.unref?.();
        return;
      }
      // `more_coming`: ask again after a random delay. A new message or the maximum wait comes first when it is earlier.
      record('wait');
      const delay = TURN_RECHECK_MIN_MS + this.random() * (TURN_RECHECK_MAX_MS - TURN_RECHECK_MIN_MS);
      turn.recheckTimer = setTimeout(() => { turn.recheckTimer = undefined; this.ask(turn, true); }, delay);
      turn.recheckTimer.unref?.();
    });
  }

  private record(turn: TurnState, judgment: TurnJudgment, context: TurnJudgeContext, action: string): void {
    const probability = judgment.probability === null ? '-' : judgment.probability.toFixed(2);
    const held = Math.max(0, Math.round((Date.now() - turn.firstAt) / 1000));
    try {
      this.deps.log?.(`[turn-gate] verdict=${judgment.verdict} p=${probability}  silence=${context.silenceSeconds} recheck=${context.recheck} held=${held} action=${action}`);
    } catch { /* A diagnostic never changes the gate. */ }
  }

  private finish(turn: TurnState, foldQueued: boolean, stalled: boolean): void {
    if (turn.released) return;
    turn.released = true;
    if (turn.quietTimer) clearTimeout(turn.quietTimer);
    if (turn.recheckTimer) clearTimeout(turn.recheckTimer);
    if (turn.maxTimer) clearTimeout(turn.maxTimer);
    const id = keyText(turn.key);
    if (this.turns.get(id) === turn) this.turns.delete(id);
    try { this.deps.onTurn?.(turn.key, turn.messages); } catch (error) { this.report(error); }
    // The messages of the turn that have no job (image, file, video, audio, other kinds) go to the job that runs the turn, in message order.
    const jobless = turn.messages.filter((message) => !message.hasJob).map((message) => message.messageId);
    this.deps.release(turn.key, { foldQueued, ...(stalled ? { stalled: true } : {}), ...(jobless.length > 0 ? { turnMessageIds: jobless } : {}) });
  }

  private report(error: unknown): void {
    try { this.deps.onError?.(error); } catch { /* A diagnostic never changes the gate. */ }
  }
}
