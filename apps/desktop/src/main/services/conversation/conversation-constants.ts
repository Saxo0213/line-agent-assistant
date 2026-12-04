/** After `more_coming`, the Buffer judge asks again after a random delay between these bounds (uniform). */
export const TURN_RECHECK_MIN_MS = 3_000;
export const TURN_RECHECK_MAX_MS = 5_000;
/** The longest wait of one Turn, counted from the occurred_at of its first pending message. */
export const TURN_MAX_WAIT_MS = 30_000;
/** Quiet window when the judge is unavailable and the last message is text: the Turn starts when no new message came for this long. */
export const TURN_QUIET_MIN_MS = 3_000;
export const TURN_QUIET_MAX_MS = 5_000;

/** After 5 fast retries in a row, a failed snapshot or RESPOND is retried after this delay. */
export const SLOW_RETRY_MS = 60_000;

/** The wait times of the Buffer judge. A test passes small values. */
export interface ConversationTiming {
  slowRetryMs: number;
  recheckMinMs: number;
  recheckMaxMs: number;
  maxWaitMs: number;
  quietMinMs: number;
  quietMaxMs: number;
}

export const DEFAULT_CONVERSATION_TIMING: ConversationTiming = {
  slowRetryMs: SLOW_RETRY_MS,
  recheckMinMs: TURN_RECHECK_MIN_MS,
  recheckMaxMs: TURN_RECHECK_MAX_MS,
  maxWaitMs: TURN_MAX_WAIT_MS,
  quietMinMs: TURN_QUIET_MIN_MS,
  quietMaxMs: TURN_QUIET_MAX_MS,
};
