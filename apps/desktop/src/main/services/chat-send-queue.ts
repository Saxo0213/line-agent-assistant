/** The kind of a queued send. `answer` goes before the queued `progress` sends; `final` stays in order. */
export type ChatSendKind = 'answer' | 'progress' | 'final';

export interface ChatSendItem<T> {
  /** The chat: account, chat type and chat id. */
  chatKey: string;
  jobId: string;
  kind: ChatSendKind;
  /** The text that the send will carry. The gap before a `progress` send depends on its length. */
  text?: string;
  /** The inbound message that this send answers. Null or absent: the send has no subject and never carries a reply quote. */
  subjectMessageId?: string | null;
  /**
   * `replyTo` is the subject when it differs from the subject of the last confirmed send of the chat, else null (a reply quote only when the subject changes).
   * The first send of a chat after the app started has no last subject, so it quotes its subject.
   */
  send: (replyTo: string | null) => Promise<T>;
  /** True when the result of `send` is a confirmed send. Only then does the subject become the last subject of the chat. Default: any result that is not a throw. */
  confirmed?: (result: T) => boolean;
}

/** The most chats whose last subject the queue keeps (oldest dropped first). */
const MAX_LAST_SUBJECTS = 2000;

export const CHAT_SEND_GAP_MIN_MS = 1000;
export const CHAT_SEND_GAP_MAX_MS = 5000;
const GAP_FULL_CHARS = 120;
const GAP_JITTER_MS = 500;

/**
 * The count of composed characters of a text. A line that starts with 【轉貼 (for example 【轉貼：網頁】) starts a pasted block. The block
 * ends at the next line that starts with 【 and is not a 【轉貼 line. The lines of a pasted block and the 【轉貼…】 line itself do not
 * count. All other lines count, except data lines. A data line is a line inside a code fence (the fence lines too), a table line (it has
 * `|` or a tab), a line with a URL (`http://`, `https://`, `line://`), or a line in which letters (\p{L}) are fewer than half of the
 * non-space characters (numbers, dates, amounts, codes, paths).
 */
export function composedLength(text: string): number {
  let inFence = false;
  let pasted = false;
  let total = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('【轉貼')) { pasted = true; continue; }
    if (line.startsWith('【')) pasted = false;
    if (pasted) continue;
    if (!line) continue;
    if (line.startsWith('```')) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (line.includes('|') || line.includes('\t') || /https?:\/\/|line:\/\//i.test(line)) continue;
    const chars = [...line.replace(/\s/gu, '')];
    const letters = chars.filter((char) => /\p{L}/u.test(char)).length;
    if (letters * 2 < chars.length) continue;
    total += [...line].length;
  }
  return total;
}

/**
 * The gap before a progress send: 1000 ms plus up to 4000 ms by the composed length of the text (the lines outside pasted blocks and data lines; full at 120 characters), plus a jitter
 * of -500 to +500 ms, kept from 1000 ms to 5000 ms. A text of data lines only gets 1000 ms. `random` returns a value from 0 to 1 (a test
 * gives a fixed one).
 */
export function gapMs(text: string, random: () => number = Math.random): number {
  const composed = composedLength(text);
  // A text with no composed character (data lines only) gets exactly 1000 ms: no jitter.
  if (composed === 0) return CHAT_SEND_GAP_MIN_MS;
  const base = CHAT_SEND_GAP_MIN_MS + 4000 * Math.min(1, composed / GAP_FULL_CHARS);
  const jitter = (random() * 2 - 1) * GAP_JITTER_MS;
  return Math.min(CHAT_SEND_GAP_MAX_MS, Math.max(CHAT_SEND_GAP_MIN_MS, base + jitter));
}

interface QueuedItem {
  jobId: string;
  kind: ChatSendKind;
  text: string;
  /** The gap before this send; chosen once, when the item is first at the head. */
  gap?: number;
  /** The subject of the item (null: none). */
  subject: string | null;
  /** Runs the send with the reply quote. Resolves true when the send is confirmed; false for a throw or an unconfirmed result. */
  run: (replyTo: string | null) => Promise<boolean>;
  drop: () => void;
}

interface ChatLane {
  items: QueuedItem[];
  working: boolean;
  /** The end time of the last send of the chat (0: none). */
  lastSentAt: number;
  /** Ends the gap wait early so that the worker reads the queue again. */
  wake?: (() => void) | undefined;
  /** The timer that removes the lane when it stays idle. */
  cleanup?: ReturnType<typeof setTimeout> | undefined;
}

/**
 * One ordered send queue per chat. The sends of a chat run one at a time and are never joined. A `progress` send waits until its gap
 * (gapMs of its text) has passed since the end of the last send of the chat; it goes at once when the chat had no send for that long.
 * An `answer` and a `final` send have no gap. An `answer` goes before the queued `progress` sends (behind the other answers); a `final`
 * send stays behind the items that are queued before it. `dropJob` removes the queued sends of a job that are not `final`.
 * Each item can name its subject (the inbound message that it answers). At the send moment the queue gives `send` the reply quote:
 * the subject when it differs from the subject of the last confirmed send of the chat, else null.
 * The queue keeps nothing on disk.
 */
export class ChatSendQueue {
  private readonly lanes = new Map<string, ChatLane>();
  /** The subject of the last confirmed send per chat. It outlives the lane; it lives in memory only, so a restart clears it. */
  private readonly lastSubjects = new Map<string, string>();

  private rememberSubject(chatKey: string, subject: string): void {
    this.lastSubjects.delete(chatKey);
    this.lastSubjects.set(chatKey, subject);
    if (this.lastSubjects.size > MAX_LAST_SUBJECTS) this.lastSubjects.delete(this.lastSubjects.keys().next().value!);
  }

  /** `gapMs`: the gap for a text (a test can replace it). `now`: the clock. */
  constructor(private readonly options: { gapMs?: (text: string) => number; now?: () => number } = {}) {}

  /** Resolves with the result of `send`, or `dropped` when `dropJob` removed the item before its turn. */
  enqueue<T>(item: ChatSendItem<T>): Promise<T | 'dropped'> {
    return new Promise<T | 'dropped'>((resolve, reject) => {
      const queued: QueuedItem = {
        jobId: item.jobId,
        kind: item.kind,
        text: item.text ?? '',
        subject: item.subjectMessageId ?? null,
        run: (replyTo) => item.send(replyTo).then(
          (value) => { resolve(value); return item.confirmed ? item.confirmed(value) : true; },
          (error: unknown) => { reject(error); return false; }),
        drop: () => resolve('dropped'),
      };
      let lane = this.lanes.get(item.chatKey);
      if (!lane) { lane = { items: [], working: false, lastSentAt: 0 }; this.lanes.set(item.chatKey, lane); }
      if (item.kind === 'answer') {
        const firstProgress = lane.items.findIndex((entry) => entry.kind === 'progress');
        if (firstProgress >= 0) lane.items.splice(firstProgress, 0, queued); else lane.items.push(queued);
      } else lane.items.push(queued);
      lane.wake?.();
      if (!lane.working) {
        if (lane.cleanup) { clearTimeout(lane.cleanup); lane.cleanup = undefined; }
        lane.working = true;
        void this.work(item.chatKey, lane);
      }
    });
  }

  /** The queued sends of the job that are not sent yet and are not `final` resolve `dropped`. A send in progress is not stopped. */
  dropJob(jobId: string): void {
    for (const lane of this.lanes.values()) {
      const kept: QueuedItem[] = [];
      for (const entry of lane.items) {
        if (entry.jobId === jobId && entry.kind !== 'final') entry.drop(); else kept.push(entry);
      }
      lane.items = kept;
      lane.wake?.();
    }
  }

  private async work(chatKey: string, lane: ChatLane): Promise<void> {
    const now = this.options.now ?? Date.now;
    const gapOf = this.options.gapMs ?? ((text: string) => gapMs(text));
    try {
      while (lane.items.length > 0) {
        const head = lane.items[0]!;
        // Only a progress send waits for its gap. The wait ends early when the queue changes (a drop, an answer that goes first).
        let wait = 0;
        if (head.kind === 'progress' && lane.lastSentAt > 0) {
          head.gap ??= gapOf(head.text);
          wait = lane.lastSentAt + head.gap - now();
        }
        if (wait > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => { lane.wake = undefined; resolve(); }, wait);
            lane.wake = () => { clearTimeout(timer); lane.wake = undefined; resolve(); };
          });
          continue;
        }
        const next = lane.items.shift()!;
        // A reply quote only when the subject differs from the last confirmed subject of the chat.
        const replyTo = next.subject !== null && next.subject !== this.lastSubjects.get(chatKey) ? next.subject : null;
        try {
          if (await next.run(replyTo) && next.subject !== null) this.rememberSubject(chatKey, next.subject);
        } finally { lane.lastSentAt = now(); }
      }
    } finally {
      lane.working = false;
      if (lane.items.length > 0) { lane.working = true; void this.work(chatKey, lane); }
      else this.scheduleIdleCleanup(chatKey, lane);
    }
  }

  /**
   * Removes an idle lane once its last send is older than the longest gap (a lane that is gone then has no gap rule to keep). A send that comes before
   * the cleanup finds the lane and keeps the gap rule. The timer never holds the process.
   */
  private scheduleIdleCleanup(chatKey: string, lane: ChatLane): void {
    const now = this.options.now ?? Date.now;
    if (lane.cleanup) clearTimeout(lane.cleanup);
    const remaining = Math.max(0, lane.lastSentAt + CHAT_SEND_GAP_MAX_MS - now());
    lane.cleanup = setTimeout(() => {
      lane.cleanup = undefined;
      if (lane.working || lane.items.length > 0 || this.lanes.get(chatKey) !== lane) return;
      if (now() - lane.lastSentAt >= CHAT_SEND_GAP_MAX_MS) this.lanes.delete(chatKey); else this.scheduleIdleCleanup(chatKey, lane);
    }, remaining);
    lane.cleanup.unref?.();
  }
}
