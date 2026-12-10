import type { PoolClient } from 'pg';
import type { AgentProvider, WritableConversationKey } from '@line-agent/contracts';
import type {
  AdmitTurnJobInput, AdmitTurnJobResult, ConversationKey, ConversationMessage, ConversationRepository, ConversationSession,
  ReceiveMessageResult, TurnJobDecision,
} from '@line-agent/database';
import { absorbSteeredMessages, consumeSuspendRequest, setAbsorbedVersion } from '@line-agent/database';
import type { TurnJudgeContext, TurnJudgment, TurnVerdict } from '../direct-turn-gate.js';
import { DEFAULT_CONVERSATION_TIMING, type ConversationTiming } from './conversation-constants.js';
import { renderTurnPrompt, type TurnPromptMessage } from './turn-prompt.js';
import { parseAgentPromptPrefix } from '../trigger-router.js';

/** The OLD generation of each provider session of a chat that a close retired. */
export type RetiredGenerations = Partial<Record<'codex' | 'claude' | 'agy', number>>;

/** What `close` returns: the chat and the old generations, for the distill after the reset. */
export interface ClosedSession { key: ConversationKey; retired: RetiredGenerations }

/** What `closeForCommand` returns. See closeForCommand. */
export interface CloseOutcome { closed: ClosedSession | null; replay: boolean; jobIds: string[] }

/** What a close did inside its transaction. `sessionId` and `seen` are null when no Session was open. */
interface ClosedInLock { ignored: number; sessionId: string | null; seen: SeenGenerations | null; retired: RetiredGenerations; endedTurn: CancelledTurn | null }

/** The Turn that a close cancelled (the Session had an open Turn). The shape of EndedTurn in conversation-runtime-port.ts. */
export interface CancelledTurn { sessionId: string; turnId: string; jobId: string; accountId: string; chatId: string; status: 'cancelled' }

/**
 * What `stop` returns: the ids of the jobs that the application of the `/stop` cancelled in the database (recorded with the command). `replay` is
 * true for a retry of a command that was applied before. The caller stops only these jobs physically, never other jobs of the chat (they may belong to
 * a newer Session), and cleans only the resident processes that serve these jobs or are idle.
 */
export interface StopScope { jobIds: string[]; replay: boolean }

/** The heal reads this many unresolved routes in one batch. */
const RECONCILE_BATCH = 200;

/** The job functions of the message repository that the service uses. MessageRepository fits this type. */
export interface ConversationJobs {
  admitTurnJob(client: PoolClient, input: AdmitTurnJobInput): Promise<AdmitTurnJobResult>;
  updateQueuedJobPrompt(client: PoolClient, jobId: string, prompt: string): Promise<boolean>;
  /** Changes the prompt of a running job (the steer echo adds messages to its Turn). Without it the prompt of a running job stays as it was. */
  updateRunningJobPrompt?(client: PoolClient, jobId: string, prompt: string): Promise<boolean>;
}

/** One stored message of a Turn, with what the prompt needs. */
export interface TurnMessageContent {
  messageId: string;
  /** The sender of the message. The sender of the last message of the Turn is the sender of the Turn job. */
  senderId: string;
  kind: string;
  text: string | null;
  attachmentName: string | null;
}

export interface ConversationServiceDeps {
  repository: ConversationRepository;
  jobs: ConversationJobs;
  /**
   * Cancels the queued and running jobs of the chat in the database, inside the transaction of `/stop`, `/new` and the UI actions (after the queue lock
   * and the Session lock), and returns their ids. The ids are recorded with the command (LINE) and returned to the caller for the physical stop.
   */
  cancelJobs?(client: PoolClient, key: ConversationKey, options?: { includeSharedRoom?: boolean }): Promise<string[]>;
  /**
   * The provider session generation + 1 of a chat, inside the closing transaction (AgentRepository.bumpConversationGeneration). The close
   * (`/new`) calls it in the transaction that closes the Session: the generation changes if and only if the Session closes. With a command
   * message the same transaction marks the route of the command as applied, so the reset that follows does not raise the generation again
   * (one `/new` is one increment). It returns the OLD generation of each provider session. The generation in the database is what a job claim
   * checks. The command handler stops the recorded jobs and the resident processes physically after the commit.
   */
  bumpGeneration?(client: PoolClient, key: ConversationKey, commandMessageId?: string): Promise<RetiredGenerations>;
  /**
   * The distill of the old generation after `/new` closed the Session and the chat was reset (design 13, port of CliTalkAgent): it reads the
   * completed Turns of the old generation that were not distilled yet. A job that was cancelled by the reset is not a completed item. A
   * failure is logged and never blocks the command.
   */
  distillRetired?(key: ConversationKey, retired: RetiredGenerations): Promise<void>;
  /**
   * True when the start-up gate is closed at construction: no judge starts and no RESPOND runs until `openGate()`. The facade sets it so that no
   * Turn job is created before the restart pass (recoverInterruptedState, recoverAfterRestart, settle restart, recover) succeeded.
   */
  gated?: boolean;
  /** Asks if the person finished the turn. The same contract as DirectTurnGateDeps.judge. Never throws. */
  judge(key: WritableConversationKey, context: TurnJudgeContext): Promise<TurnVerdict | TurnJudgment>;
  /** The decision for the Turn job (provider, workspace, authorization), or null when the chat is no longer served. */
  resolveAdmission(key: ConversationKey, senderId: string): Promise<TurnJobDecision | null>;
  /** The active worker binding of the account, or null when it has none. */
  activeBinding(accountId: string): Promise<{ workerInstanceId: string; controlEpoch: number } | null>;
  /** The stored content of the messages (the order of the result does not matter; a missing message is skipped). */
  loadTurnMessages(accountId: string, messageIds: readonly string[]): Promise<TurnMessageContent[]>;
  /**
   * Extra text for the prompt of a Turn (for example the task block), or an empty string. The service appends it after a blank line to the
   * rendered Turn text, in RESPOND and when a message joins a queued Turn. An error is logged and gives no extra text.
   */
  turnContext?(key: ConversationKey, messageIds: readonly string[]): Promise<string>;
  /**
   * Called after the RESPOND transaction committed. `failed` means the job was created in the failed state (a workspace failure).
   * `messageIds` are the messages of the Turn, in order.
   */
  onJobQueued(key: ConversationKey, jobId: string, firstMessageId: string, status: 'queued' | 'failed', messageIds: readonly string[]): void | Promise<void>;
  /**
   * Called once, after the commit of a close (`/new`, UI new session) that cancelled an open Turn. The Turn gets no end through the job callback
   * (the Session is closed), so the facade wakes the tasks of the Turn here. A throw is logged and changes nothing.
   */
  onTurnEnded?(turn: CancelledTurn): void | Promise<void>;
  /**
   * The Interrupt Controller (design 14). `receive` calls `onMessage(sessionId)` after a message was stored in a Session that is processing or responding.
   * The call must not throw; a throw is logged. Without it such a message stays pending and becomes the next Turn.
   */
  interrupt?: { onMessage(sessionId: string): void };
  /** One `[conv]` line per event. It has no message text, no MID and no chat id. */
  log(line: string): void;
  random?: () => number;
  now?: () => number;
  /** Wait times. Default: the constants of conversation-constants.ts. */
  timing?: Partial<ConversationTiming>;
}

/**
 * The result of endTurnInLock: the next state of the Session, its key, and the generation of the judge and of the binding wait that
 * the Session had inside the lock. `suspended` means that the Agent asked to pause (YIELD) and no message is pending.
 */
export interface TurnEnd { state: 'collecting' | 'idle' | 'suspended'; key: ConversationKey; seen: SeenGenerations }

export interface ReceiveInput {
  key: ConversationKey;
  messageId: string;
  /** The sender of the message. The service reads the sender of a Turn from loadTurnMessages. */
  senderId: string;
  kind: string;
  occurredAt: Date;
  providerOverride?: AgentProvider;
}

export type RespondOutcome =
  | { kind: 'queued'; jobId: string; status: 'queued' | 'failed' }
  /** The version changed, or the Session is not collecting: nothing was done. */
  | { kind: 'stale' }
  /** The account has no active binding: the Session stays collecting. */
  | { kind: 'waiting_binding' }
  /** The chat is not served or the grant is gone: the pending messages are ignored and the Session is idle. */
  | { kind: 'ignored'; reason: 'not_served' | 'not_authorized' | 'no_agent_session'; count: number };

/** Thrown inside the RESPOND transaction to roll it back when the account has no active binding. */
class WaitsForBinding extends Error {
  /**
   * `none`: activeBinding gave null. `admission`: the binding that RESPOND used was refused by the authority check of the job admission.
   * `used` is the binding that RESPOND used (null for `none`).
   */
  constructor(readonly key: ConversationKey, readonly source: 'none' | 'admission',
    readonly used: { workerInstanceId: string; controlEpoch: number } | null) { super('The account has no active binding.'); }
}

interface Judge {
  sessionId: string;
  key: ConversationKey;
  /** context_version at the last snapshot. RESPOND uses it as expectedVersion. */
  version: number;
  /** When the last message came (ms). Null until the first snapshot after a restart: the occurred_at of the last pending message. */
  lastAt: number | null;
  lastKind: string;
  /** The quiet window of the last message. It is picked when the message comes. */
  quietMs: number;
  /** occurred_at of the first pending message + the longest wait. */
  deadline: number;
  lastVerdict: TurnVerdict | undefined;
  asking: boolean;
  /** A message came while the question was open: the answer is old and the Session is asked again. */
  dirty: boolean;
  firing: boolean;
  /** Increases when RESPOND starts. An answer of an older epoch is dropped. */
  epoch: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Runs independently of the judge call: it ends the wait at `deadline`. */
  deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  /** Failures in a row. A success resets the counter. */
  snapshotFailures: number;
  respondFailures: number;
  /** The generation of the last creation or start of this judge (ConversationService.generation). */
  startGen: number;
}

/** What `/stop`, `/new` and the Turn end saw inside the Session lock: the generation of the judge and of the binding wait (0 = none). */
export interface SeenGenerations { judge: number; waiting: number }

const SAVEPOINT = 'conv_respond';
/** After this many fast retries in a row the judge of a Session retries with the slow delay. */
const MAX_FAILURES_IN_A_ROW = 5;

/**
 * Buffer judge and RESPOND of the conversation runtime (design 12-b). The state is in the database (ConversationRepository);
 * only the timers are in memory. The service does not import line-service or agent-service: the caller gives the dependencies.
 */
export class ConversationService {
  private readonly judges = new Map<string, Judge>();
  /** Sessions whose RESPOND found no active binding. bindingRestored judges them again. */
  private readonly waiting = new Map<string, { key: ConversationKey; gen: number }>();
  /** Counts every judge creation, judge start and binding-wait registration. `/stop` and `/new` compare it to find what started after their lock. */
  private generation = 0;
  private readonly repository: ConversationRepository;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly timing: ConversationTiming;
  private disposed = false;
  /** False while the start-up gate is closed (deps.gated): no judge starts and no RESPOND runs. Messages are stored as usual. */
  private gateOpen: boolean;
  /** The Sessions that asked for a judge while the gate was closed. `fresh` is true when one of the asks came from a new message. */
  private readonly deferred = new Map<string, { key: ConversationKey; fresh: boolean }>();

  constructor(private readonly deps: ConversationServiceDeps) {
    this.repository = deps.repository;
    this.gateOpen = deps.gated !== true;
    this.random = deps.random ?? Math.random;
    this.now = deps.now ?? Date.now;
    this.timing = { ...DEFAULT_CONVERSATION_TIMING, ...deps.timing };
  }

  /**
   * Stores one message in the Session (events MESSAGE_RECEIVED, then MESSAGE_BUFFERED or MESSAGE_GROUPED). A message that joins a queued
   * Turn updates the prompt of the Turn job in the same transaction. After the commit, a collecting Session starts or updates its judge.
   */
  async receive(message: ReceiveInput): Promise<ReceiveMessageResult> {
    const result = await this.repository.receiveMessage({
      accountId: message.key.accountId, chatId: message.key.chatId, messageId: message.messageId, kind: message.kind,
      occurredAt: message.occurredAt,
      // A message with a provider override never joins a queued Turn: it stays pending and becomes the next Turn.
      ...(message.providerOverride ? { providerOverride: message.providerOverride, joinQueuedTurn: false } : {}),
    }, async (client, inserted) => {
      const sessionId = inserted.session.sessionId;
      await this.repository.appendEvent(client, { sessionId, type: 'MESSAGE_RECEIVED', payload: { kind: message.kind, version: inserted.version },
        idempotencyKey: `MESSAGE_RECEIVED:${sessionId}:${message.messageId}`, messageId: message.messageId });
      if (inserted.attachedTurnId) {
        await this.refreshQueuedJobPrompt(client, inserted.session, inserted.attachedTurnId);
        await this.repository.appendEvent(client, { sessionId, type: 'MESSAGE_GROUPED', payload: { turnId: inserted.attachedTurnId, version: inserted.version },
          idempotencyKey: `MESSAGE_GROUPED:${sessionId}:${message.messageId}`, messageId: message.messageId,
          ...(inserted.session.activeJobId ? { jobId: inserted.session.activeJobId } : {}) });
      } else {
        await this.repository.appendEvent(client, { sessionId, type: 'MESSAGE_BUFFERED', payload: { version: inserted.version },
          idempotencyKey: `MESSAGE_BUFFERED:${sessionId}:${message.messageId}`, messageId: message.messageId });
      }
      // A message that moves a suspended Session to collecting resumes it (design 13): the event is in the same transaction as the move.
      if (inserted.previousState === 'suspended') {
        await this.repository.appendEvent(client, { sessionId, type: 'SESSION_RESUMED', payload: { version: inserted.version },
          idempotencyKey: `SESSION_RESUMED:${sessionId}:${message.messageId}`, messageId: message.messageId });
      }
    });
    // The event log lines come from ConversationRepository.appendEvent (one place for every event type).
    if (result.inserted && result.session.state === 'collecting') this.start(result.session.sessionId, message.key, true);
    // A message in a Session that is processing or responding goes to the Interrupt Controller (design 14). It stays pending; the controller decides.
    // While the start-up gate is closed the message stays pending (QUEUE behaviour).
    else if (result.inserted && this.gateOpen && (result.session.state === 'processing' || result.session.state === 'responding')) {
      try { this.deps.interrupt?.onMessage(result.session.sessionId); } catch (error) { this.log(`interrupt notify failed session=${short(result.session.sessionId)} ${errorName(error)}`); }
    }
    return result;
  }

  /**
   * Self-heal for a lost message: a live message of any age whose route is `session` but that has no conversation_messages row
   * (the call to receive failed) is given to receive now, in occurred_at order. `key` limits the work to one chat. One `[conv]` line per healed
   * message (no text, no MID). Returns the number of healed messages. When a message fails, the other messages still run, then the call throws.
   */
  async reconcile(key?: ConversationKey): Promise<number> {
    let healed = 0;
    // Batch after batch, until no unresolved route is left. A batch with a failure ends the loop (the rows would come back at once): the call throws.
    for (;;) {
      const lost = await this.repository.listUnreceivedSessionMessages({ ...(key ? { key } : {}), limit: RECONCILE_BATCH });
      if (lost.length === 0) return healed;
      let failed = 0;
      for (const item of lost) {
        const provider = item.kind === 'text' && item.text !== null ? parseAgentPromptPrefix(item.text)?.provider : undefined;
        try {
          const result = await this.receive({ key: { accountId: item.accountId, chatId: item.chatId }, messageId: item.messageId, senderId: item.senderId,
            kind: item.kind, occurredAt: item.occurredAt, ...(provider ? { providerOverride: provider } : {}) });
          healed += 1;
          this.log(`healed message session=${short(result.session.sessionId)} kind=${item.kind}`);
        } catch (error) {
          failed += 1;
          this.log(`heal failed ${errorName(error)}`);
        }
      }
      if (failed > 0) throw new Error(`The heal of ${failed} message(s) failed.`);
    }
  }

  /**
   * `/stop` of the chat: the pending messages of the active Session are ignored, a collecting Session becomes idle and its judge ends.
   * When the Session has an active job, the event RESPONSE_CANCELLED is written with the job id; the state of a Session with a job stays
   * (the end of the job moves it). The call does nothing when the chat has no active Session.
   */
  async stop(key: ConversationKey, commandMessageId?: string): Promise<StopScope> {
    const lineCommand = commandMessageId !== undefined;
    // A retry of a command that was applied (the acknowledgement failed): only its recorded job ids are returned, for the physical stop. Nothing is
    // cancelled or ignored again, so a retry never reaches a Session or a job that came after the command.
    if (lineCommand) {
      const recorded = await this.repository.commandRecord(key.accountId, commandMessageId);
      if (recorded) return { jobIds: recorded.jobIds, replay: true };
    }
    // The boundary of the command for the messages that a failed receive lost: the durable arrival position of its route (null for a call without a message).
    const boundary = lineCommand ? commandMessageId : null;
    await this.holdLostMessagesWithoutSession(key, boundary);
    // The application: ONE transaction at the place of the command in the order of the chat (queue lock, Session lock, provider sessions, job rows).
    const result = await this.inChatOrder(key, async (client, session) => {
      // A concurrent execution of the same command applied it first: only the recorded ids.
      if (lineCommand) {
        const recorded = await this.repository.commandRecord(key.accountId, commandMessageId, client);
        if (recorded) return { scope: { jobIds: recorded.jobIds, replay: true } as StopScope, stopped: null };
      }
      const jobIds = await this.deps.cancelJobs?.(client, key) ?? [];
      if (lineCommand) await this.repository.recordCommandApplied(client, { accountId: key.accountId, chatId: key.chatId, messageId: commandMessageId, command: 'stop', jobIds });
      if (lineCommand && session) await this.writeCommandApplied(client, session, commandMessageId, 'stop');
      return { scope: { jobIds, replay: false } as StopScope, stopped: session ? await this.stopInLock(client, session, { commandMessageId: boundary }) : null };
    });
    this.stopCommitted(result.stopped);
    return result.scope;
  }

  /**
   * A message that a failed receive lost (a Session route with no Session row yet) and that the command passes must not come back into a Session after
   * the command. With no Session open, the command makes the empty Session that holds the message as ignored. With a Session open, that Session holds it.
   */
  private async holdLostMessagesWithoutSession(key: ConversationKey, commandMessageId: string | null): Promise<void> {
    if (await this.repository.findActiveSession(key) === null && await this.repository.hasUnreceivedSessionMessages(key, commandMessageId)) {
      await this.repository.getOrCreateActiveSession(key);
    }
  }

  /**
   * Runs `effect` in ONE transaction at the place of a command in the order of its chat. The lock order is the queue lock, then the Session row of the
   * Session that is open at lock time (the effect then also locks the provider session rows and the job rows). There is no target and no generation
   * comparison: the command is handled after the messages before it (the lane of the chat runs `receive()` for them first), so the Session that is open
   * now is the Session of the command. A Session that closed, or opened, between the read and the lock gives a new read (three tries).
   * `session` is null when no Session is open (the effect changes no Session state).
   */
  private async inChatOrder<T>(key: ConversationKey, effect: (client: PoolClient, session: ConversationSession | null) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const found = await this.repository.findActiveSession(key);
      const outcome: { value: T } | null = found
        ? await this.repository.withSessionLock(found.sessionId, async (client, session) => session.closedAt !== null ? null : { value: await effect(client, session) }, { queueLock: true })
        : await this.repository.withQueueLock(key, async (client) => await this.repository.findActiveSessionIn(client, key) !== null ? null : { value: await effect(client, null) });
      if (outcome) return outcome.value;
    }
    throw new Error('The Session of the chat changed during the command three times.');
  }

  /**
   * UI stop of one job of a direct chat (design 01: the same effect as `/stop`). One transaction (queue lock, then Session lock): the target is
   * checked, the jobs of the chat are cancelled in the database and the Session state changes. The target is right when the job is the active job of
   * the open Session, or when its Turn (`turnId`) is the active Turn (a continuation job of the Turn counts: it carries the same turn_id). The caller
   * stops exactly the returned job ids physically. Null when the target is not right: the Session and its pending messages stay, and the caller stops
   * only the job.
   */
  async stopForJob(key: ConversationKey, jobId: string, turnId: string | null): Promise<{ jobIds: string[] } | null> {
    const found = await this.repository.findActiveSession(key);
    if (!found) return null;
    const result = await this.repository.withSessionLock(found.sessionId, async (client, session) => {
      if (session.closedAt !== null) return null;
      if (session.activeJobId !== jobId && !(turnId !== null && session.activeTurnId === turnId)) return null;
      const jobIds = await this.deps.cancelJobs?.(client, key) ?? [];
      // A UI stop has no command boundary: every Session route that is not received at this time is ignored in the same transaction (a message whose
      // `receive()` failed once must not start a reply when the retry comes after the stop).
      return { jobIds, stopped: await this.stopInLock(client, session, { commandMessageId: null }) };
    }, { queueLock: true });
    this.stopCommitted(result?.stopped ?? null);
    return result ? { jobIds: result.jobIds } : null;
  }

  /**
   * The Session effect of a stop, in the caller's Session lock: the pending messages are ignored and a collecting Session becomes idle.
   * A QUEUED Turn (its job was cancelled in the same transaction and never ran) is detached here: the Session becomes IDLE with no active Turn, so no
   * later message can join the cancelled Turn, and the late callback of the cancelled job (endCancelledQueuedTurn) finds a Turn that is not active
   * and changes nothing. A running Turn keeps its state: the end of its job moves the Session.
   * `unreceived`: the messages that a failed receive lost and that the route of the command passes (`commandMessageId`: the boundary by the durable
   * arrival position of the routes; null inside: no boundary). Null: none.
   */
  private async stopInLock(client: PoolClient, session: ConversationSession, unreceived: { commandMessageId: string | null } | null) {
    const ignored = await this.repository.ignorePending(client, session.sessionId)
      + (unreceived ? await this.repository.ignoreUnreceivedSessionMessages(client, session, unreceived.commandMessageId) : 0);
    const collecting = session.state === 'collecting';
    if (collecting || session.state === 'queued') await this.repository.setState(client, session.sessionId, 'idle', null);
    // A running Turn (processing or responding) goes to INTERRUPTING in the same transaction as the job cancel. Turn and active job stay;
    // the end of the job leaves INTERRUPTING for IDLE or COLLECTING (leaveTurnInLock).
    else if ((session.state === 'processing' || session.state === 'responding') && session.activeJobId !== null) await this.repository.setState(client, session.sessionId, 'interrupting');
    // The person stopped the reply: that is not a YIELD. The request is cleared here, so the end of the job gives idle (or collecting).
    await consumeSuspendRequest(client, session.sessionId);
    if (session.activeJobId) {
      await this.repository.appendEvent(client, { sessionId: session.sessionId, type: 'RESPONSE_CANCELLED', payload: { reason: 'stop', ignored },
        idempotencyKey: `RESPONSE_CANCELLED:${session.sessionId}:${session.activeJobId}:stop`, jobId: session.activeJobId });
    }
    return { ignored, collecting, hadJob: session.activeJobId !== null, sessionId: session.sessionId, seen: this.seenGenerations(session.sessionId) };
  }

  private stopCommitted(result: { ignored: number; collecting: boolean; hadJob: boolean; sessionId: string; seen: SeenGenerations } | null): void {
    if (!result) return;
    // After the commit (a rollback keeps the judge). A judge or a wait that started after the lock stays.
    this.dropSession(result.sessionId, result.seen);
    this.log(`stop session=${short(result.sessionId)} ignored=${result.ignored} collecting=${result.collecting} job=${result.hadJob}`);
  }

  /**
   * `/new` of the chat: the judge ends, the pending messages are ignored and the Session is closed with the provider session generation + 1. The
   * next message opens a new Session. Returns the old generations for `distillRetired` (the command handler calls it after the reset), or null
   * when nothing was closed (no Session, or a retry of a command that was applied).
   */
  async close(key: ConversationKey, commandMessageId?: string, options: { ui?: boolean } = {}): Promise<ClosedSession | null> {
    return (await this.closeForCommand(key, commandMessageId, options)).closed;
  }

  /**
   * `close` with what the caller needs for the rest of the command. A LINE `/new` (a command message id) and a UI action (`options.ui`, or a call
   * without an id) apply the same way: ONE transaction at the place of the command in the order of the chat (queue lock, Session lock, provider
   * sessions, job rows). It cancels the jobs of the chat in the database, closes the Session that is open at lock time, raises the generation once and,
   * for a LINE command, records the application with the cancelled job ids. `jobIds` are the jobs that the caller stops physically.
   * `replay`: a LINE command that was applied before (the reset or the acknowledgement failed): `jobIds` are the recorded ones, nothing is cancelled or
   * closed again, `closed` is null (no second distill).
   */
  async closeForCommand(key: ConversationKey, commandMessageId?: string, options: { ui?: boolean } = {}): Promise<CloseOutcome> {
    const lineCommand = commandMessageId !== undefined && options.ui !== true;
    if (lineCommand) {
      const recorded = await this.repository.commandRecord(key.accountId, commandMessageId);
      if (recorded) return { closed: null, replay: true, jobIds: recorded.jobIds };
    }
    const boundary = lineCommand ? commandMessageId : null;
    await this.holdLostMessagesWithoutSession(key, boundary);
    const result = await this.inChatOrder(key, async (client, session) => {
      if (lineCommand) {
        const recorded = await this.repository.commandRecord(key.accountId, commandMessageId, client);
        if (recorded) return { outcome: { closed: null, replay: true, jobIds: recorded.jobIds } as CloseOutcome, closed: null };
      }
      // `/new` and the UI new session end the context of the shared Agent room too: its jobs are cancelled and recorded in this transaction.
      const jobIds = await this.deps.cancelJobs?.(client, key, { includeSharedRoom: true }) ?? [];
      const closed = await this.closeInLock(client, key, session, commandMessageId, boundary);
      if (lineCommand) await this.repository.recordCommandApplied(client, { accountId: key.accountId, chatId: key.chatId, messageId: commandMessageId, command: 'new', jobIds });
      return { outcome: { closed: { key, retired: closed.retired }, replay: false, jobIds } as CloseOutcome, closed };
    });
    await this.closeCommitted(result.closed);
    return result.outcome;
  }

  /**
   * The effect of a close in the caller's locked transaction: the event, the pending messages ignored, the Session closed and the provider session
   * generation + 1. One transaction: a failure rolls everything back, so there is no state with a closed Session and an old generation, or a new
   * generation and an open Session. `session` is null when no Session is open (the generation is raised alone).
   */
  private async closeInLock(client: PoolClient, key: ConversationKey, session: ConversationSession | null, commandMessageId: string | undefined, boundary: string | null): Promise<ClosedInLock> {
    let ignored = 0;
    let endedTurn: CancelledTurn | null = null;
    if (session) {
      if (commandMessageId) await this.writeCommandApplied(client, session, commandMessageId, 'new');
      // An open Turn (its job is cancelled in this transaction) gets its terminal event on the Session that closes now. The late callback of the
      // job finds a closed Session and changes nothing, so this is the only end of the Turn: the tasks wake after the commit (closeCommitted).
      if (session.activeTurnId !== null && ['queued', 'processing', 'responding', 'interrupting'].includes(session.state)) {
        const written = await this.repository.appendEvent(client, { sessionId: session.sessionId, type: 'RESPONSE_CANCELLED',
          payload: { turnId: session.activeTurnId, status: 'cancelled', reason: 'new' },
          idempotencyKey: `RESPONSE_CANCELLED:${session.sessionId}:${session.activeJobId ?? session.activeTurnId}:new`, ...(session.activeJobId ? { jobId: session.activeJobId } : {}) });
        if (written) endedTurn = { sessionId: session.sessionId, turnId: session.activeTurnId, jobId: session.activeJobId ?? '', accountId: session.accountId, chatId: session.chatId, status: 'cancelled' };
      }
      // The messages of the chat that the command passes (a lost receive) are written ignored into the Session that closes now.
      ignored = await this.repository.ignorePending(client, session.sessionId) + await this.repository.ignoreUnreceivedSessionMessages(client, session, boundary);
      await this.repository.closeSession(session.sessionId, client);
    }
    const retired = await this.deps.bumpGeneration?.(client, key, commandMessageId) ?? {};
    return { ignored, sessionId: session?.sessionId ?? null, seen: session ? this.seenGenerations(session.sessionId) : null, retired, endedTurn };
  }

  private async closeCommitted(closed: ClosedInLock | null): Promise<void> {
    if (!closed || !closed.sessionId || !closed.seen) return;
    this.dropSession(closed.sessionId, closed.seen);
    this.log(`close session=${short(closed.sessionId)} ignored=${closed.ignored}`);
    if (closed.endedTurn && this.deps.onTurnEnded) {
      try { await this.deps.onTurnEnded(closed.endedTurn); } catch (error) { this.log(`onTurnEnded failed session=${short(closed.sessionId)} ${errorName(error)}`); }
    }
  }

  /**
   * The distill of the closed Session, for the OLD generation, after the reset of the chat (the old jobs are cancelled and the resident process
   * is stopped). A job that completed during the reset is still in the old generation and is read. It never throws: a failure is logged.
   */
  async distillRetired(closed: ClosedSession): Promise<void> {
    try { await this.deps.distillRetired?.(closed.key, closed.retired); } catch (error) { this.log(`distill after close failed ${errorName(error)}`); }
  }

  /** Writes the event COMMAND_APPLIED (no scope data: the scope is the row of command_scopes) in the transaction of the Session effect. */
  private async writeCommandApplied(client: PoolClient, session: ConversationSession, commandMessageId: string, command: 'stop' | 'new'): Promise<void> {
    await this.repository.appendEvent(client, { sessionId: session.sessionId, type: 'COMMAND_APPLIED', payload: { command },
      idempotencyKey: `COMMAND_APPLIED:${session.accountId}:${commandMessageId}`, messageId: commandMessageId });
  }

  /** Ends the judge of the Session (if any) and forgets a binding wait. */
  private dropSession(sessionId: string, seen: SeenGenerations): void {
    const judge = this.judges.get(sessionId);
    // A judge or a wait that started after the Session lock (a later message) belongs to a message that the command did not ignore: it stays.
    if (judge && judge.startGen === seen.judge) this.drop(judge);
    const wait = this.waiting.get(sessionId);
    if (wait && wait.gen === seen.waiting) this.waiting.delete(sessionId);
  }

  /** The generation of the judge and of the binding wait of the Session now. 0 means none. Call it inside the Session lock. */
  private seenGenerations(sessionId: string): SeenGenerations {
    return { judge: this.judges.get(sessionId)?.startGen ?? 0, waiting: this.waiting.get(sessionId)?.gen ?? 0 };
  }

  /** A slash command comes: when the Session is collecting, RESPOND at once with the current version. Returns null when nothing was collecting. */
  async respondNow(key: ConversationKey): Promise<RespondOutcome | null> {
    if (!this.gateOpen) return null;
    const sessionId = this.findSession(key);
    if (!sessionId) return null;
    const snapshot = await this.snapshot(sessionId);
    if (!snapshot.ok || snapshot.session.state !== 'collecting' || snapshot.pending.length === 0) return null;
    const judge = this.ensureJudge(sessionId, key);
    if (judge.firing) return null;
    return this.fire(judge, false, snapshot.session.contextVersion);
  }

  /** The account has an active binding again: judge every Session of the account that waited for it. */
  bindingRestored(accountId: string): void {
    for (const [sessionId, { key }] of [...this.waiting]) {
      if (key.accountId !== accountId) continue;
      this.waiting.delete(sessionId);
      this.start(sessionId, key, true);
    }
  }

  /**
   * The job of the Turn ended. The Session becomes collecting (pending messages exist) or idle, and loses its active job.
   * The call changes nothing when jobId is not the active job of the Session.
   */
  async turnEnded(sessionId: string, jobId: string): Promise<void> {
    const next = await this.repository.withSessionLock(sessionId, (client, session) => this.endTurnInLock(client, session, jobId));
    this.turnEndCommitted(sessionId, next);
  }

  /**
   * The logic of turnEnded for a caller that already holds the Session lock (withSessionLock): the Session changes state in
   * the caller's transaction. Returns null when nothing changed. After the commit the caller passes the result to turnEndCommitted,
   * which logs and starts the judge.
   * The Agent request to pause (suspend_requested, YIELD) is read and cleared in the same transaction: no pending message gives
   * `suspended`, pending messages give `collecting`. Without the request: `collecting` when messages are pending, else `idle`.
   */
  async endTurnInLock(client: PoolClient, session: ConversationSession, jobId: string): Promise<TurnEnd | null> {
    if (session.activeJobId !== jobId) return null;
    return this.leaveTurnInLock(client, session);
  }

  /**
   * The one function that moves a Session out of queued, processing, responding or interrupting (every end of a Turn calls it): it reads and
   * clears the suspend request and picks `suspended`, `collecting` or `idle` (see endTurnInLock). The caller holds the Session lock.
   * Returns null when the Session is closed or not in one of those states.
   */
  async leaveTurnInLock(client: PoolClient, session: ConversationSession): Promise<TurnEnd | null> {
    if (session.closedAt !== null || !['queued', 'processing', 'responding', 'interrupting'].includes(session.state)) return null;
    return this.nextStateInLock(client, session);
  }

  /** The state change of leaveTurnInLock without the check of the current state (respond() uses it after its own transaction steps). */
  private async nextStateInLock(client: PoolClient, session: ConversationSession): Promise<TurnEnd> {
    const pending = await this.repository.listPending(session.sessionId, client);
    const suspend = await consumeSuspendRequest(client, session.sessionId);
    const state = pending.length > 0 ? 'collecting' as const : suspend ? 'suspended' as const : 'idle' as const;
    await this.repository.setState(client, session.sessionId, state, null);
    // The Turn ends in the state suspended (YIELD): the event is in the same transaction as the state change (design 13).
    if (state === 'suspended') {
      await this.repository.appendEvent(client, { sessionId: session.sessionId, type: 'SESSION_PAUSED', payload: {},
        idempotencyKey: `SESSION_PAUSED:${session.sessionId}:${session.activeTurnId ?? `v${session.contextVersion}`}`,
        ...(session.activeJobId ? { jobId: session.activeJobId } : {}) });
    }
    return { state, key: { accountId: session.accountId, chatId: session.chatId }, seen: this.seenGenerations(session.sessionId) };
  }

  /**
   * The part of turnEnded that runs after the commit: one log line, and the judge when messages are pending. A judge that started after the
   * lock (a later message made the Session collecting) already owns the pending messages: it stays.
   */
  turnEndCommitted(sessionId: string, next: TurnEnd | null): void {
    if (!next) return;
    this.log(`turn ended session=${short(sessionId)} next=${next.state}`);
    if (next.state !== 'collecting') return;
    const judge = this.judges.get(sessionId);
    if (judge && judge.startGen !== next.seen.judge) return;
    this.start(sessionId, next.key, true);
  }

  /** At app start: a collecting Session with pending messages is judged again, one without pending messages becomes idle. */
  async recover(): Promise<void> {
    for (const session of await this.repository.listOpenSessions('collecting')) {
      const key = { accountId: session.accountId, chatId: session.chatId };
      // Read the pending messages under the Session lock: a message that comes now cannot be missed.
      const hasPending = await this.repository.withSessionLock(session.sessionId, async (client, locked) => {
        if (locked.state !== 'collecting') return null;
        const pending = await this.repository.listPending(session.sessionId, client);
        if (pending.length === 0) await this.repository.setState(client, session.sessionId, 'idle', null);
        return pending.length > 0;
      });
      if (hasPending) this.start(session.sessionId, key, false);
    }
    // A message that a failed receive lost joins its Session now (the Session judges it as a new message).
    await this.reconcile();
  }

  /**
   * Opens the start-up gate (the restart pass is done): every Session that asked for a judge meanwhile (a message, recover(), a binding, a
   * Turn end) starts it now. Later asks start at once.
   */
  openGate(): void {
    if (this.gateOpen) return;
    this.gateOpen = true;
    const waiting = [...this.deferred];
    this.deferred.clear();
    for (const [sessionId, { key, fresh }] of waiting) this.start(sessionId, key, fresh);
  }

  /** Clears all timers. The service starts no new judge after this call. */
  dispose(): void {
    this.disposed = true;
    this.deferred.clear();
    for (const judge of this.judges.values()) { judge.epoch += 1; this.clearTimer(judge); this.clearDeadline(judge); }
    this.judges.clear();
    this.waiting.clear();
  }

  /**
   * RESPOND (COLLECTING to QUEUED) in one transaction under the Session lock. Makes the Turn, admits one job with the Turn text, and sets the
   * Session queued. When the account has no active binding the transaction rolls back and the Session stays collecting.
   * When the chat is not served, the grant is gone or the account has no Agent session, the pending messages are ignored and the Session is idle.
   */
  async respond(sessionId: string, expectedVersion: number, stalled: boolean): Promise<RespondOutcome> {
    let committed: { key: ConversationKey; jobId: string; firstMessageId: string; status: 'queued' | 'failed'; messageIds: string[] } | undefined;
    let outcome: RespondOutcome;
    // The wait of this Session as it was before the transaction. A wait that another judge registered during the transaction is not ours to delete.
    const waitBefore = this.waiting.get(sessionId)?.gen;
    try {
      outcome = await this.repository.withSessionLock(sessionId, async (client, session): Promise<RespondOutcome> => {
        const key: ConversationKey = { accountId: session.accountId, chatId: session.chatId };
        await client.query(`SAVEPOINT ${SAVEPOINT}`);
        const turn = await this.repository.createTurn(client, { sessionId, expectedVersion, stalled });
        if (!turn) return { kind: 'stale' };
        const binding = await this.deps.activeBinding(key.accountId);
        if (!binding) throw new WaitsForBinding(key, 'none', null);
        const metas = await this.repository.listTurnMessages(turn.turnId, client);
        const contents = await this.deps.loadTurnMessages(key.accountId, turn.messageIds);
        const senderId = lastSender(metas, contents);
        const refuse = async (reason: 'not_served' | 'not_authorized' | 'no_agent_session'): Promise<RespondOutcome> => {
          // The Turn was made from the pending messages. Undo it, then ignore the messages.
          await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
          const count = await this.repository.ignorePending(client, sessionId);
          await this.repository.setState(client, sessionId, 'idle', null);
          return { kind: 'ignored', reason, count };
        };
        const base = senderId === undefined ? null : await this.deps.resolveAdmission(key, senderId);
        if (!base || senderId === undefined) return refuse('not_served');
        const prompt = withTurnContext(renderMessages(metas, contents, stalled), await this.turnContextText(key, turn.messageIds));
        const override = [...metas].reverse().find((m) => m.providerOverride !== null)?.providerOverride ?? null;
        const admitted = await this.deps.jobs.admitTurnJob(client, {
          accountId: key.accountId, chatType: 'direct', chatId: key.chatId, turnId: turn.turnId, sourceMessageId: turn.messageIds[0]!,
          senderId, workerInstanceId: binding.workerInstanceId, controlEpoch: binding.controlEpoch, decision: withPrompt(base, prompt, override),
        });
        if (admitted.kind === 'no_binding') throw new WaitsForBinding(key, 'admission', binding);
        if (admitted.kind !== 'job') return refuse(admitted.kind);
        await this.repository.appendEvent(client, { sessionId, type: 'MESSAGE_GROUPED',
          payload: { turnId: turn.turnId, messageCount: turn.messageIds.length, stalled }, idempotencyKey: `MESSAGE_GROUPED:${sessionId}:turn:${turn.turnId}`,
          jobId: admitted.jobId, messageId: turn.messageIds[0]! });
        // A job that was created failed (workspace failure) is final: nothing will claim it, so the Turn ends here.
        if (admitted.status === 'failed') await this.nextStateInLock(client, session);
        else await this.repository.setState(client, sessionId, 'queued', admitted.jobId);
        committed = { key, jobId: admitted.jobId, firstMessageId: turn.messageIds[0]!, status: admitted.status, messageIds: turn.messageIds };
        return { kind: 'queued', jobId: admitted.jobId, status: admitted.status };
      });
    } catch (error) {
      if (!(error instanceof WaitsForBinding)) throw error;
      // The transaction rolled back. A stop() or close() may have completed since the lock was taken: register the wait only when the Session is
      // still open, collecting, and has pending messages (checked under the Session lock). Otherwise the Session needs no wait: ask again.
      const wait = await this.registerBindingWait(sessionId, error.key);
      if (!wait) return { kind: 'stale' };
      this.log(`respond waits for binding session=${short(sessionId)}`);
      // bindingRestored may have run before the registration above. Check again after the registration: a binding change is not missed.
      // `none`: any binding now is new. `admission`: only a binding that differs from the one that was refused is new.
      const now = await this.deps.activeBinding(error.key.accountId);
      const changed = now !== null && (error.source === 'none' || error.used === null
        || now.workerInstanceId !== error.used.workerInstanceId || now.controlEpoch !== error.used.controlEpoch);
      // Act only when the wait is still the one registered above: stop(), close() or bindingRestored() may have removed it during the read.
      if (changed && this.waiting.get(sessionId)?.gen === wait.gen) {
        this.waiting.delete(sessionId);
        this.start(sessionId, error.key, true);
      }
      return { kind: 'waiting_binding' };
    }
    // The transaction ended without a binding wait: forget the wait that existed before it (a wait of an older failed RESPOND), only that one.
    if (waitBefore !== undefined && this.waiting.get(sessionId)?.gen === waitBefore) this.waiting.delete(sessionId);
    if (outcome.kind === 'ignored') this.log(`respond ignored session=${short(sessionId)} reason=${outcome.reason} messages=${outcome.count}`);
    if (committed) {
      this.log(`respond queued session=${short(sessionId)} status=${committed.status} stalled=${stalled}`);
      try { await this.deps.onJobQueued(committed.key, committed.jobId, committed.firstMessageId, committed.status, committed.messageIds); } catch (error) {
        this.log(`onJobQueued failed session=${short(sessionId)} ${errorName(error)}`);
      }
    }
    return outcome;
  }

  /**
   * Registers the binding wait of the Session inside the Session lock, after a check that the Session is open, collecting and has pending messages.
   * Returns the registered wait, or null when the Session needs none (a stop() or close() ended the collecting). A stop() or close() that comes
   * later takes the lock after the registration, so it sees the wait and removes it.
   */
  private async registerBindingWait(sessionId: string, key: ConversationKey): Promise<{ gen: number } | null> {
    return this.repository.withSessionLock(sessionId, async (client, session) => {
      if (session.closedAt !== null || session.state !== 'collecting') return null;
      if ((await this.repository.listPending(sessionId, client)).length === 0) return null;
      const wait = { key, gen: ++this.generation };
      this.waiting.set(sessionId, wait);
      return wait;
    });
  }

  // ---- Buffer judge ----

  private findSession(key: ConversationKey): string | undefined {
    for (const judge of this.judges.values()) if (judge.key.accountId === key.accountId && judge.key.chatId === key.chatId) return judge.sessionId;
    for (const [sessionId, { key: waitingKey }] of this.waiting) if (waitingKey.accountId === key.accountId && waitingKey.chatId === key.chatId) return sessionId;
    return undefined;
  }

  private ensureJudge(sessionId: string, key: ConversationKey): Judge {
    let judge = this.judges.get(sessionId);
    if (!judge) {
      judge = { sessionId, key, version: 0, lastAt: null, lastKind: 'text', quietMs: this.timing.quietMinMs, deadline: Number.POSITIVE_INFINITY,
        lastVerdict: undefined, asking: false, dirty: false, firing: false, epoch: 0, timer: undefined, deadlineTimer: undefined,
        snapshotFailures: 0, respondFailures: 0, startGen: ++this.generation };
      this.judges.set(sessionId, judge);
    }
    return judge;
  }

  /** A new pending message, a new collecting Session, or a restart. The old answer and the timers are void; the Session is asked. */
  private start(sessionId: string, key: ConversationKey, fresh: boolean): void {
    if (this.disposed) return;
    if (!this.gateOpen) {
      const earlier = this.deferred.get(sessionId);
      this.deferred.set(sessionId, { key, fresh: fresh || earlier?.fresh === true });
      return;
    }
    const judge = this.ensureJudge(sessionId, key);
    judge.startGen = ++this.generation;
    judge.lastVerdict = undefined;
    judge.quietMs = this.timing.quietMinMs + this.random() * (this.timing.quietMaxMs - this.timing.quietMinMs);
    if (fresh) judge.lastAt = this.now();
    this.clearTimer(judge);
    if (judge.firing) { judge.dirty = true; return; }
    this.ask(judge, false);
  }

  private ask(judge: Judge, recheck: boolean): void {
    // A timer of a judge that was dropped or replaced asks nothing.
    if (this.disposed || this.judges.get(judge.sessionId) !== judge) return;
    if (judge.asking) { judge.dirty = true; return; }
    judge.asking = true;
    judge.dirty = false;
    void this.runAsk(judge, recheck, judge.epoch);
  }

  /** True when the judge was dropped or replaced since `epoch`: an answer of an older read must not change anything. */
  private judgeGone(judge: Judge, epoch: number): boolean {
    return judge.epoch !== epoch || this.judges.get(judge.sessionId) !== judge;
  }

  private async runAsk(judge: Judge, recheck: boolean, epoch: number): Promise<void> {
    // A start() during a read (a new message, bindingRestored) changes startGen and sets dirty: the value of that read is old.
    const gen = judge.startGen;
    const snapshot = await this.snapshot(judge.sessionId);
    if (this.judgeGone(judge, epoch)) return;
    if (judge.dirty || judge.startGen !== gen) {
      // Never drop the judge or act on this snapshot (for example an empty one): read a new snapshot.
      judge.asking = false;
      judge.dirty = false;
      this.ask(judge, false);
      return;
    }
    if (!snapshot.ok) {
      judge.asking = false;
      if (!this.disposed) this.retryAfterFailure(judge, 'snapshot', recheck);
      return;
    }
    judge.snapshotFailures = 0;
    if (snapshot.session.state !== 'collecting' || snapshot.pending.length === 0) { this.drop(judge); return; }
    const first = snapshot.pending[0]!;
    const last = snapshot.pending[snapshot.pending.length - 1]!;
    judge.version = snapshot.session.contextVersion;
    judge.deadline = first.occurredAt.getTime() + this.timing.maxWaitMs;
    judge.lastKind = last.kind;
    if (judge.lastAt === null) judge.lastAt = last.occurredAt.getTime();
    this.armDeadline(judge);
    const context: TurnJudgeContext = { silenceSeconds: Math.max(0, Math.round((this.now() - judge.lastAt) / 1000)), recheck };
    const key: WritableConversationKey = { accountId: judge.key.accountId, chatType: 'direct', chatId: judge.key.chatId };
    let judged: TurnVerdict | TurnJudgment;
    try { judged = await this.deps.judge(key, context); } catch { judged = 'unavailable'; }
    if (this.judgeGone(judge, epoch)) return;
    judge.asking = false;
    // A message came while the question was open: the answer is old. Ask again with a new snapshot.
    if (judge.dirty || judge.startGen !== gen) { judge.dirty = false; this.ask(judge, false); return; }
    const judgment: TurnJudgment = typeof judged === 'string' ? { verdict: judged, probability: null } : judged;
    const verdict: TurnVerdict = judgment.verdict;
    judge.lastVerdict = verdict;
    const probability = judgment.probability === null ? '-' : judgment.probability.toFixed(2);
    const waited = Math.max(0, Math.round((this.now() - first.occurredAt.getTime()) / 1000));
    this.log(`judge session=${short(judge.sessionId)} verdict=${verdict} p=${probability} silence=${context.silenceSeconds} recheck=${recheck} waited=${waited}`);
    if (verdict === 'complete') { void this.fire(judge, false); return; }
    if (verdict === 'stalled') { void this.fire(judge, true); return; }
    if (verdict === 'unavailable') {
      // The same fallback at every question. Text: the Turn starts when the quiet window since the last message has passed.
      // Other kinds: the person may send the instruction later, so only the deadline timer ends the wait.
      if (judge.lastKind === 'text') this.schedule(judge, Math.max(0, judge.quietMs - (this.now() - judge.lastAt)), 'quiet');
      return;
    }
    const delay = this.timing.recheckMinMs + this.random() * (this.timing.recheckMaxMs - this.timing.recheckMinMs);
    this.schedule(judge, delay, 'recheck');
  }

  /** Waits `delay` ms, then asks again ('recheck') or responds ('quiet'). The deadline timer comes first when it is earlier. */
  private schedule(judge: Judge, delay: number, action: 'recheck' | 'quiet'): void {
    this.clearTimer(judge);
    judge.timer = setTimeout(() => {
      judge.timer = undefined;
      if (action === 'recheck') this.ask(judge, true);
      else void this.fire(judge, false);
    }, delay);
    judge.timer.unref?.();
  }

  /**
   * The longest wait runs on its own timer, also while the judge call is open. At the deadline the Session responds
   * (stalled when the last verdict was more_coming or stalled) and the late answer of the judge is dropped (epoch).
   */
  private armDeadline(judge: Judge): void {
    this.clearDeadline(judge);
    judge.deadlineTimer = setTimeout(() => {
      judge.deadlineTimer = undefined;
      void this.fire(judge, judge.lastVerdict === 'more_coming' || judge.lastVerdict === 'stalled');
    }, Math.max(0, judge.deadline - this.now()));
    judge.deadlineTimer.unref?.();
  }

  private clearTimer(judge: Judge): void {
    if (judge.timer) { clearTimeout(judge.timer); judge.timer = undefined; }
  }

  private clearDeadline(judge: Judge): void {
    if (judge.deadlineTimer) { clearTimeout(judge.deadlineTimer); judge.deadlineTimer = undefined; }
  }

  /** RESPOND for the judge. A stale result asks again. A binding wait or an error ends the judge or retries. */
  private async fire(judge: Judge, stalled: boolean, version: number = judge.version): Promise<RespondOutcome> {
    // A timer of a judge that was dropped or replaced responds to nothing.
    if (judge.firing || this.judges.get(judge.sessionId) !== judge) return { kind: 'stale' };
    judge.firing = true;
    judge.epoch += 1;
    judge.asking = false;
    judge.dirty = false;
    // What the judge looked like when RESPOND began. A stop() or close() drops the judge (epoch changes); a start() sets dirty and changes startGen.
    const epoch = judge.epoch;
    const gen = judge.startGen;
    this.clearTimer(judge);
    this.clearDeadline(judge);
    let outcome: RespondOutcome;
    try {
      outcome = await this.respond(judge.sessionId, version, stalled);
    } catch (error) {
      judge.firing = false;
      this.log(`respond failed session=${short(judge.sessionId)} ${errorName(error)}`);
      if (this.disposed || this.judgeGone(judge, epoch)) return { kind: 'stale' };
      // A message came during RESPOND: ask again at once with a new snapshot.
      if (judge.dirty || judge.startGen !== gen) { judge.dirty = false; this.ask(judge, false); return { kind: 'stale' }; }
      // The Session stays collecting. Ask again after a random delay; after MAX_FAILURES_IN_A_ROW failures, after the slow delay.
      this.retryAfterFailure(judge, 'respond', true);
      return { kind: 'stale' };
    }
    judge.firing = false;
    judge.respondFailures = 0;
    // A stop() or close() dropped the judge during RESPOND: the old outcome changes no judge state.
    if (this.judgeGone(judge, epoch)) return outcome;
    if (outcome.kind === 'stale' || judge.dirty || judge.startGen !== gen) { judge.dirty = false; this.ask(judge, false); } else this.judges.delete(judge.sessionId);
    return outcome;
  }

  /** The Session and its pending messages, read under the Session lock. `ok: false` means the read failed (not that the Session is inactive). */
  private async snapshot(sessionId: string): Promise<{ ok: true; session: ConversationSession; pending: ConversationMessage[] } | { ok: false }> {
    try {
      return await this.repository.withSessionLock(sessionId, async (client, session) => ({
        ok: true as const, session, pending: await this.repository.listPending(sessionId, client) }));
    } catch (error) {
      this.log(`snapshot failed session=${short(sessionId)} ${errorName(error)}`);
      return { ok: false };
    }
  }

  /** Random delay for a retry after a failure (the same bounds as the recheck). */
  private retryDelay(): number {
    return this.timing.recheckMinMs + this.random() * (this.timing.recheckMaxMs - this.timing.recheckMinMs);
  }

  /**
   * Counts one failure in a row. The first MAX_FAILURES_IN_A_ROW failures retry after a random delay (3-5 s). Later failures retry after
   * the slow delay (SLOW_RETRY_MS) for as long as the Session is collecting with pending messages (runAsk drops the judge when it is not).
   * One log line marks the switch to the slow delay.
   */
  private retryAfterFailure(judge: Judge, what: 'snapshot' | 'respond', recheck: boolean): void {
    const failures = what === 'snapshot' ? ++judge.snapshotFailures : ++judge.respondFailures;
    const slow = failures > MAX_FAILURES_IN_A_ROW;
    if (failures === MAX_FAILURES_IN_A_ROW + 1) this.log(`judge retries slowly session=${short(judge.sessionId)} after ${MAX_FAILURES_IN_A_ROW} ${what} failures`);
    this.clearTimer(judge);
    judge.timer = setTimeout(() => { judge.timer = undefined; this.ask(judge, recheck); }, slow ? this.timing.slowRetryMs : this.retryDelay());
    judge.timer.unref?.();
  }

  /** Ends the judge of the Session: the timers stop and an answer that is still open is dropped. */
  private drop(judge: Judge): void {
    judge.epoch += 1;
    judge.asking = false;
    judge.dirty = false;
    this.clearTimer(judge);
    this.clearDeadline(judge);
    if (this.judges.get(judge.sessionId) === judge) this.judges.delete(judge.sessionId);
  }

  private async refreshQueuedJobPrompt(client: PoolClient, session: ConversationSession, turnId: string): Promise<void> {
    if (!session.activeJobId) return;
    const metas = await this.repository.listTurnMessages(turnId, client);
    const contents = await this.deps.loadTurnMessages(session.accountId, metas.map((m) => m.messageId));
    const prompt = withTurnContext(renderMessages(metas, contents, await this.repository.isTurnStalled(client, turnId)),
      await this.turnContextText({ accountId: session.accountId, chatId: session.chatId }, metas.map((m) => m.messageId)));
    const changed = await this.deps.jobs.updateQueuedJobPrompt(client, session.activeJobId, prompt);
    this.log(`job prompt updated session=${short(session.sessionId)} changed=${changed} messages=${metas.length}`);
  }

  /**
   * The steer echo of a running Turn job: the Agent read these messages into its turn. In one transaction under the Session lock: the pending
   * messages become `in_turn` in the Turn, they are recorded in job_supplied_messages, the prompt of the job is refreshed the same way as for a
   * queued Turn, and absorbed_version of the generation rises to the highest version of the messages. Nothing changes when the Session is closed
   * or its active Turn is another Turn. Returns the ids that are in the Turn now.
   */
  async absorbSteered(input: { sessionId: string; jobId: string; turnId: string; generationId: string | null; messageIds: readonly string[] }): Promise<string[]> {
    return this.repository.withSessionLock(input.sessionId, async (client, session) => {
      if (session.closedAt !== null || session.activeTurnId !== input.turnId) return [];
      await absorbSteeredMessages(client, { sessionId: input.sessionId, turnId: input.turnId, jobId: input.jobId, messageIds: input.messageIds });
      const wanted = new Set(input.messageIds);
      const metas = await this.repository.listTurnMessages(input.turnId, client);
      const absorbed = metas.filter((meta) => wanted.has(meta.messageId));
      if (absorbed.length === 0) return [];
      const { changed } = await this.refreshRunningJobPrompt(client, session, input.turnId, input.jobId);
      if (input.generationId) await setAbsorbedVersion(client, input.generationId, Math.max(...absorbed.map((meta) => meta.version)));
      this.log(`steer absorbed session=${short(input.sessionId)} messages=${absorbed.length} prompt=${changed}`);
      return absorbed.map((meta) => meta.messageId);
    });
  }

  /**
   * Renders the Turn again from its stored messages (the same text as the prompt of a queued Turn job) and stores it as the prompt of the running
   * job. The caller holds the Session lock. Returns the text and whether the job row changed. Used by the steer echo and by the REPLAN generation.
   */
  async refreshRunningJobPrompt(client: PoolClient, session: ConversationSession, turnId: string, jobId: string): Promise<{ prompt: string; changed: boolean }> {
    const metas = await this.repository.listTurnMessages(turnId, client);
    const contents = await this.deps.loadTurnMessages(session.accountId, metas.map((meta) => meta.messageId));
    const prompt = withTurnContext(renderMessages(metas, contents, await this.repository.isTurnStalled(client, turnId)),
      await this.turnContextText({ accountId: session.accountId, chatId: session.chatId }, metas.map((meta) => meta.messageId)));
    const changed = await this.deps.jobs.updateRunningJobPrompt?.(client, jobId, prompt) ?? false;
    return { prompt, changed };
  }

  /** The extra prompt text of the Turn messages. A missing dep or an error gives an empty string. */
  private async turnContextText(key: ConversationKey, messageIds: readonly string[]): Promise<string> {
    if (!this.deps.turnContext) return '';
    try { return await this.deps.turnContext(key, messageIds); } catch (error) {
      this.log(`turnContext failed ${errorName(error)}`);
      return '';
    }
  }

  private log(line: string): void {
    try { this.deps.log(`[conv] ${line}`); } catch { /* A diagnostic never changes the service. */ }
  }
}

const short = (sessionId: string): string => sessionId.slice(0, 8);
const errorName = (error: unknown): string => error instanceof Error ? error.name : 'error';

/** The messages of a Turn as prompt lines, in the order of `metas`. A message without stored content gives no line. */
function renderMessages(metas: readonly ConversationMessage[], contents: readonly TurnMessageContent[], stalled: boolean): string {
  const byId = new Map(contents.map((content) => [content.messageId, content]));
  const lines: TurnPromptMessage[] = [];
  // A Turn of more than one message shows the short id of each message, so that reply_item can name one (replyTo).
  const marked = metas.length > 1;
  for (const meta of metas) {
    const content = byId.get(meta.messageId);
    if (content) lines.push({ kind: meta.kind, text: content.text, attachmentName: content.attachmentName, ...(marked ? { id: meta.messageId } : {}) });
  }
  return renderTurnPrompt(lines, { stalled });
}

/** The Turn text plus the extra context after a blank line. An empty context changes nothing. */
function withTurnContext(prompt: string, context: string): string {
  return context.length > 0 ? `${prompt}\n\n${context}` : prompt;
}

/** The sender of the last message of the Turn that has stored content. */
function lastSender(metas: readonly ConversationMessage[], contents: readonly TurnMessageContent[]): string | undefined {
  const byId = new Map(contents.map((content) => [content.messageId, content]));
  for (let index = metas.length - 1; index >= 0; index -= 1) {
    const content = byId.get(metas[index]!.messageId);
    if (content) return content.senderId;
  }
  return undefined;
}

/**
 * The decision of the admission with the Turn prompt, and the provider of the last `/agent <provider>` message when there is one.
 * An override pins the provider of the job: the failover router prefers it over the chat preference.
 */
function withPrompt(decision: TurnJobDecision, prompt: string, override: AgentProvider | null): TurnJobDecision {
  const pinned = override === null ? {} : { providerPinned: true as const };
  if (decision.eligible) return { ...decision, prompt, provider: override ?? decision.provider, ...pinned };
  return { ...decision, ...pinned, workspaceFailure: { ...decision.workspaceFailure, prompt, provider: override ?? decision.workspaceFailure.provider } };
}
