import type { WritableConversationKey } from '@line-agent/contracts';
import type { AgentReaction, AgentReactionPhase, AgentReactionSink } from './agent-service.js';

/** Messages kept for each account in the lane of waiting reactions. */
const LANE_LIMIT = 16;
/** Ended job ids are kept this long (ms) to ignore a late call. */
const ENDED_TTL_MS = 60 * 60 * 1000;
const LINE_MESSAGE_ID = /^(?:0|[1-9][0-9]*)$/;

export type StatusOutcome = 'completed' | 'failed' | 'cancelled' | 'interrupted';

interface ChatState {
  /** Queued jobs of the chat (not folded, not running). */
  queued: Set<string>;
  /** The running job of the chat. */
  running: string | null;
  /** Rises by one on each enqueue, start, fold and end of the chat. */
  version: number;
  /** The status message of the chat: the newest message that the Agent took in. */
  messageId: string | null;
  /** The reaction that was queued last for `messageId` (null: none; UNDO: cleared). */
  shown: AgentReaction | null;
  /** The status of the chat that `messageId` shows now; null when the chat shows no status. */
  last: AgentReaction | null;
  /** The phase of `last` (null when `last` is null). */
  lastPhase: AgentReactionPhase | null;
  /** The job that queued the last reaction for `messageId`. */
  jobId: string;
  /** `messageId` shows the failure SAD of a job: nothing else is sent to it and the move to a newer message does not clear it. */
  failed: boolean;
}

interface JobState { chat: string; key: WritableConversationKey; newest: string | null }

interface Entry {
  chat: string;
  jobId: string;
  key: WritableConversationKey;
  messageId: string;
  reaction: AgentReaction;
  phase: AgentReactionPhase;
}

interface Lane { active: boolean; current: string | null; queue: Entry[] }

const chatIdentity = (key: WritableConversationKey): string => JSON.stringify([key.accountId, key.chatType, key.chatId]);

/** The numerically largest valid LINE message id of the list, or null. */
function newestOf(ids: ReadonlyArray<string | null | undefined>): string | null {
  let newest: string | null = null;
  for (const id of ids) {
    if (typeof id !== 'string' || !LINE_MESSAGE_ID.test(id)) continue;
    if (newest === null || BigInt(id) > BigInt(newest)) newest = id;
  }
  return newest;
}

/**
 * One status message for each chat (docs/architecture/agent-status-reactions.md). The queued and running jobs of a chat and the status
 * message are kept in memory, and every method that changes them is synchronous. Reactions go out through one ordered lane for each
 * account: one `onReaction` call at a time. A failure is ignored. The marker does not stop on shutdown: `drain` waits for the lanes.
 */
export class ChatStatusMarker {
  private readonly chats = new Map<string, ChatState>();
  private readonly jobs = new Map<string, JobState>();
  /** Ended job id to the time it ended. An entry older than ENDED_TTL_MS goes at the next insert. */
  private readonly ended = new Map<string, number>();
  private readonly lanes = new Map<string, Lane>();
  private readonly runs = new Set<Promise<void>>();

  constructor(private readonly sink: AgentReactionSink | undefined) {}

  /** The change counter of the chat; a decision that awaited the database compares it before and after. */
  version(key: WritableConversationKey): number { return this.chats.get(chatIdentity(key))?.version ?? 0; }

  /**
   * A job was queued. Its messages are taken in. The chat shows AMAZING when no job of the chat runs. A job that ended is ignored (a late call).
   * A retry of a job does not call this: the retried job enters the marker at its claim (`start`).
   */
  enqueue(key: WritableConversationKey, jobId: string, messageIds: ReadonlyArray<string | null | undefined>): void {
    if (!this.sink || this.ended.has(jobId)) return;
    const state = this.stateOf(key);
    state.queued.add(jobId);
    this.jobOf(key, jobId);
    state.version++;
    this.take(key, state, jobId, messageIds);
    if (state.running === null) this.setStatus(key, state, jobId, 'AMAZING', 'queued');
  }

  /**
   * A job was claimed. Its messages are taken in, then the chat shows NICE. The database claimed the job, so this call is authoritative:
   * it ignores `ended` and removes the job id from it (a retry claims the same job id again).
   */
  start(key: WritableConversationKey, jobId: string, messageIds: ReadonlyArray<string | null | undefined>): void {
    if (!this.sink) return;
    this.ended.delete(jobId);
    const state = this.stateOf(key);
    state.queued.delete(jobId);
    state.running = jobId;
    this.jobOf(key, jobId);
    state.version++;
    this.take(key, state, jobId, messageIds);
    this.setStatus(key, state, jobId, 'NICE', 'running');
  }

  /** A queued job was folded into the lead: it leaves the queue and the lead takes its newest message. */
  fold(key: WritableConversationKey, followerJobId: string, leadJobId: string): void {
    if (!this.sink) return;
    const state = this.chats.get(chatIdentity(key));
    const follower = this.jobs.get(followerJobId);
    this.remember(followerJobId);
    if (!state) return;
    state.queued.delete(followerJobId);
    this.jobs.delete(followerJobId);
    state.version++;
    const lead = this.jobs.get(leadJobId);
    if (lead && follower?.newest && (lead.newest === null || BigInt(follower.newest) > BigInt(lead.newest))) lead.newest = follower.newest;
  }

  /**
   * The job was cancelled before the marker knew it (the cancel came before the late `enqueue`): a later `enqueue` must ignore it. A job that
   * runs in the marker is not affected: its pump ends it.
   */
  markEnded(jobId: string): void {
    const info = this.jobs.get(jobId);
    if (info && this.chats.get(info.chat)?.running === jobId) return;
    this.remember(jobId);
  }

  /** The chat of a job that is queued in the marker (not running); null for any other job. A cancel path uses it to end a queued job. */
  queuedKeyOf(jobId: string): WritableConversationKey | null {
    const info = this.jobs.get(jobId);
    if (!info || this.chats.get(info.chat)?.running === jobId) return null;
    return info.key;
  }

  /** A queued or running job took in messages (segment INSERT, steer echo, REPLAN). A job that ended changes nothing. */
  takeIn(key: WritableConversationKey, jobId: string, messageIds: ReadonlyArray<string | null | undefined>): void {
    if (!this.sink || !this.jobs.has(jobId)) return;
    const state = this.chats.get(chatIdentity(key));
    if (state) this.take(key, state, jobId, messageIds);
  }

  /**
   * A job ended. A failure sends SAD to the newest message of the job and keeps it. Then: another running job keeps the status; a queued
   * job (in memory, or `dbQueued`) gives AMAZING; otherwise the end status goes out (a failure clears the status message with UNDO when it is
   * not the SAD message).
   */
  end(key: WritableConversationKey, jobId: string, outcome: StatusOutcome, dbQueued: boolean, dbAuthoritative = false): void {
    if (!this.sink) return;
    this.endNow(jobId, outcome, dbQueued, dbAuthoritative);
  }

  private endNow(jobId: string, outcome: StatusOutcome, dbQueued: boolean, dbAuthoritative: boolean): void {
    const info = this.jobs.get(jobId);
    if (!info) { this.remember(jobId); return; }
    const state = this.chats.get(info.chat);
    this.jobs.delete(jobId);
    this.remember(jobId);
    if (!state) return;
    state.queued.delete(jobId);
    // `dbAuthoritative`: the database read of the caller succeeded and the chat did not change meanwhile. Then the database is the truth for the
    // queue. This is safe because one pump serves a chat, so no other job of the chat is claimed while this job ends; a job that is queued in
    // memory but not queued in the database was cancelled (by a path that did not tell the marker) or folded. It leaves the marker here.
    if (dbAuthoritative && !dbQueued) {
      for (const id of state.queued) { this.jobs.delete(id); this.remember(id); }
      state.queued.clear();
    }
    if (state.running === jobId) state.running = null;
    state.version++;
    const sadTarget = outcome === 'failed' ? info.newest : null;
    if (sadTarget !== null) {
      if (sadTarget === state.messageId) { state.failed = true; state.shown = 'SAD'; state.jobId = jobId; }
      this.push({ chat: info.chat, jobId, key: info.key, messageId: sadTarget, reaction: 'SAD', phase: 'failed' });
    }
    if (state.running !== null) return;
    if (state.queued.size > 0 || dbQueued) this.setStatus(info.key, state, jobId, 'AMAZING', 'queued');
    else if (outcome === 'failed') {
      if (sadTarget !== null && sadTarget === state.messageId) { state.last = null; state.lastPhase = null; }
      else this.setStatus(info.key, state, jobId, 'UNDO', 'completed');
    } else if (outcome === 'completed') this.setStatus(info.key, state, jobId, 'UNDO', 'completed');
    else if (outcome === 'cancelled') this.setStatus(info.key, state, jobId, 'FUN', 'cancelled');
    else this.setStatus(info.key, state, jobId, 'OMG', 'interrupted');
  }

  /** One step of the rotation of the running job: the status message shows the reaction. */
  rotate(key: WritableConversationKey, jobId: string, reaction: AgentReaction): void {
    if (!this.sink) return;
    const state = this.chats.get(chatIdentity(key));
    if (state && state.running === jobId) this.setStatus(key, state, jobId, reaction, 'running');
  }

  /** True while a reaction of the chat is in flight or waits in the lane. */
  isBusy(key: WritableConversationKey): boolean {
    const id = chatIdentity(key);
    const lane = this.lanes.get(key.accountId);
    return !!lane && (lane.current === id || lane.queue.some((entry) => entry.chat === id));
  }

  /** Resolves when no reaction is in flight or waiting. */
  async drain(): Promise<void> {
    while (this.runs.size > 0) await Promise.allSettled([...this.runs]);
  }

  private remember(jobId: string): void {
    const now = Date.now();
    this.ended.delete(jobId);
    this.ended.set(jobId, now);
    // The map is in insertion order, so the old entries are at the front.
    for (const [id, at] of this.ended) {
      if (now - at <= ENDED_TTL_MS) break;
      this.ended.delete(id);
    }
  }

  private stateOf(key: WritableConversationKey): ChatState {
    const id = chatIdentity(key);
    let state = this.chats.get(id);
    if (!state) {
      state = { queued: new Set(), running: null, version: 0, messageId: null, shown: null, last: null, lastPhase: null, jobId: '', failed: false };
      this.chats.set(id, state);
    }
    return state;
  }

  private jobOf(key: WritableConversationKey, jobId: string): JobState {
    let job = this.jobs.get(jobId);
    if (!job) { job = { chat: chatIdentity(key), key, newest: null }; this.jobs.set(jobId, job); }
    return job;
  }

  /**
   * The messages become candidates for the status message. Only the numerically largest valid LINE message id counts, and only when it is
   * larger than the current status message. A move clears the old message (UNDO) and shows the current status on the new one.
   */
  private take(key: WritableConversationKey, state: ChatState, jobId: string, messageIds: ReadonlyArray<string | null | undefined>): void {
    const newest = newestOf(messageIds);
    if (newest === null) return;
    const job = this.jobOf(key, jobId);
    if (job.newest === null || BigInt(newest) > BigInt(job.newest)) job.newest = newest;
    const chat = chatIdentity(key);
    if (state.messageId !== null && BigInt(newest) <= BigInt(state.messageId)) return;
    if (state.messageId !== null && state.shown !== null && state.shown !== 'UNDO' && !state.failed) {
      this.push({ chat, jobId: state.jobId, key, messageId: state.messageId, reaction: 'UNDO',
        phase: state.lastPhase === 'running' ? 'running' : 'queued' });
    }
    state.messageId = newest;
    state.shown = null;
    state.failed = false;
    if (state.last !== null) {
      state.jobId = jobId;
      state.shown = state.last;
      this.push({ chat, jobId, key, messageId: newest, reaction: state.last, phase: state.lastPhase ?? 'queued' });
    }
  }

  /** The status of the chat changed. An end phase leaves the chat without a status. The same reaction is not sent twice. */
  private setStatus(key: WritableConversationKey, state: ChatState, jobId: string, reaction: AgentReaction, phase: AgentReactionPhase): void {
    const isEnd = phase !== 'queued' && phase !== 'running';
    state.last = isEnd ? null : reaction;
    state.lastPhase = isEnd ? null : phase;
    state.jobId = jobId;
    if (state.messageId === null || state.failed) return;
    // The message shows this reaction already, or UNDO has nothing to clear.
    if (state.shown === reaction || (reaction === 'UNDO' && state.shown === null)) return;
    state.shown = reaction;
    this.push({ chat: chatIdentity(key), jobId, key, messageId: state.messageId, reaction, phase });
  }

  /** At most one waiting entry for each message: a newer entry replaces it, except a waiting SAD. At the limit the oldest non-SAD entry goes. */
  private push(entry: Entry): void {
    if (!this.sink) return;
    // A community gets no status reaction: linejs has no cancel-reaction method for Square, so a shown reaction could not be cleared.
    if (entry.key.chatType === 'community') return;
    const slot = entry.key.accountId;
    let lane = this.lanes.get(slot);
    if (!lane) { lane = { active: false, current: null, queue: [] }; this.lanes.set(slot, lane); }
    const index = lane.queue.findIndex((item) => item.chat === entry.chat && item.messageId === entry.messageId);
    if (index >= 0) {
      if (lane.queue[index]!.reaction === 'SAD') return;
      lane.queue[index] = entry;
    } else {
      if (lane.queue.length >= LANE_LIMIT) {
        const drop = lane.queue.findIndex((item) => item.reaction !== 'SAD');
        if (drop < 0) return;
        lane.queue.splice(drop, 1);
      }
      lane.queue.push(entry);
    }
    if (!lane.active) this.startLane(slot, lane, this.sink);
  }

  /** The loop ends in the same turn as its last empty-queue check, so a push never finds a lane that is active but finished. */
  private startLane(slot: string, lane: Lane, sink: AgentReactionSink): void {
    lane.active = true;
    const run: Promise<void> = (async () => {
      try {
        while (lane.queue.length > 0) {
          const next = lane.queue.shift()!;
          lane.current = next.chat;
          try { await sink(next.jobId, next.key, next.messageId, next.reaction, next.phase); }
          catch { /* Display only: a failed reaction never changes the job. */ }
          lane.current = null;
        }
      } finally {
        lane.active = false;
        lane.current = null;
        if (lane.queue.length === 0) { if (this.lanes.get(slot) === lane) this.lanes.delete(slot); }
        else this.startLane(slot, lane, sink);
      }
    })();
    this.runs.add(run);
    void run.finally(() => { this.runs.delete(run); });
  }
}
