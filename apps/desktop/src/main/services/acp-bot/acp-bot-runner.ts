import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { AcpClient, AcpError, type AcpAgentInfo, type AcpHttpMcpServer, type AcpPermissionRequest } from '@line-agent/agent-bridge';
import { AcpStopReasonSchema, type AcpBotRecord, type AcpPermissionOption, type AcpStopReason } from '@line-agent/contracts';
import {
  cancelOpenPermissionRequestsOfTurn, cancelQueuedTurnsOfBot, claimNextTurn, createPermissionRequest, decidePermissionRequest, finishTurn, getBot, getBotSession,
  issueAcpBotToken, recordBotMessage, revokeAcpBotToken, setBotSession, setPermissionRequestLineMessageId,
  type AcpBotTurnRecord,
} from '@line-agent/database';
import type { AuditErrorCode, AuditReasonCode } from '../operational-audit.js';
import { mapAcpToolKind, permissionQuestionText, turnFailureText, turnReplyText } from './acp-bot-texts.js';
import type { AcpRunnerHost, AcpRuntimeState } from './types.js';

/** The role scope of the Agent account (the token reaches the Agent account only). */
const AGENT_ROLE_SCOPE = 'role:AGENT';
/** Start, initialize and session open together. The agent gets this long before the turn fails. */
const START_TIMEOUT_MS = 60_000;
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const HALT_WAIT_MS = 8_000;
const OPTIONS_MAX = 16;
/** The limit of `acp_bot_turns.result_text` (the database check). A longer text is cut; the cut text goes to LINE too. */
const RESULT_TEXT_MAX = 1_000_000;
const RESULT_TRUNCATED_LINE = '\n（回覆過長，已截斷）';
/** An image that is not downloaded yet gets this long before the prompt names it as text. */
const DOWNLOAD_WAIT_MS = 60_000;

/** The longest text that goes to LINE in one reply. The stored `result_text` keeps the longer text (RESULT_TEXT_MAX). */
const LINE_REPLY_MAX = 5_000;

function limitResultText(text: string): string {
  const chars = Array.from(text);
  if (chars.length <= RESULT_TEXT_MAX) return text;
  return chars.slice(0, RESULT_TEXT_MAX - Array.from(RESULT_TRUNCATED_LINE).length).join('') + RESULT_TRUNCATED_LINE;
}

/** The LINE reply: a longer text is cut and ends with a line that names the full length. */
function limitLineText(text: string): string {
  const chars = Array.from(text);
  if (chars.length <= LINE_REPLY_MAX) return text;
  const tail = `\n（回覆過長，完整內容共 ${chars.length} 字，已截斷）`;
  return chars.slice(0, LINE_REPLY_MAX - Array.from(tail).length).join('') + tail;
}
const IMAGE_MIME: Readonly<Record<string, string>> = { '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };

const AUDIT_BASE_CODES: readonly string[] = ['ACP_SPAWN_FAILED', 'ACP_PROTOCOL_ERROR', 'ACP_AUTH_REQUIRED', 'ACP_TURN_TIMEOUT', 'ACP_PROCESS_EXITED', 'ACP_CANCELLED'];
/** The audit trigger accepts the six base codes only. The full code with its suffix goes to `acp_bot_turns.error_code`. */
const auditCode = (error: AcpError): AuditErrorCode | undefined => AUDIT_BASE_CODES.includes(error.baseCode) ? error.baseCode : undefined;

type StopSource = 'admin' | 'shutdown';
interface CurrentTurn {
  turnId: string;
  stop: StopSource | undefined;
  promptActive: boolean;
  /** The one deadline of the turn (start + turn_timeout_minutes), in ms since the epoch. */
  deadlineAt: number;
  /** Set before the open tool questions are cancelled in the database. A question that comes later is refused. */
  requestsCancelled: boolean;
  /** Aborts the waits of the turn (the image download) at a stop and at the deadline. */
  abort: AbortController;
}
type CloseReason = 'idle' | 'operator' | 'shutdown' | 'failed' | 'changed';
const REASON_CODES: Readonly<Record<CloseReason, AuditReasonCode>> = {
  idle: 'unknown', operator: 'operator_action', shutdown: 'shutdown', failed: 'worker_exit', changed: 'operator_action',
};

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new AcpError('ACP_TURN_TIMEOUT', 'The agent did not start in time')), ms); });
  try { return await Promise.race([work, deadline]); } finally { if (timer) clearTimeout(timer); }
}

/**
 * One runner for one bot (docs/architecture/acp-bots.md). It starts the process at the first turn, runs the turns of the queue one by one,
 * and closes the process after `idle_minutes` without a turn. The token of the process lives from the start of the process to its end.
 */
export class AcpBotRunner {
  private client: AcpClient | undefined;
  /** The client that is in start, initialize or session open. A stop closes it. */
  private starting: AcpClient | undefined;
  private agent: AcpAgentInfo | undefined;
  private token: { tokenId: string; expiresAtMs: number } | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private idleMs = 30 * 60_000;
  private draining = false;
  private pendingWake = false;
  private drainPromise: Promise<void> = Promise.resolve();
  private current: CurrentTurn | undefined;
  private stale = false;
  private readonly turnWaiters = new Set<string>();
  /** The code of the last failure; cleared when a process starts. */
  lastErrorCode: string | null = null;

  constructor(readonly botId: string, private readonly host: AcpRunnerHost) {}

  get state(): AcpRuntimeState {
    if (this.current) return 'running';
    if (this.client) return 'idle';
    return this.lastErrorCode ? 'error' : 'stopped';
  }

  /**
   * The bot settings changed. An idle process closes at once (its token is revoked). A running turn keeps its process;
   * the process closes after that turn.
   */
  async invalidate(): Promise<void> {
    if (this.current || this.draining) { this.stale = true; return; }
    this.stale = false;
    if (this.client) await this.closeProcess('changed');
  }

  /** Starts the loop over the queue, or tells a running loop to look again. */
  wake(): void {
    if (this.host.closing) return;
    if (this.draining) { this.pendingWake = true; return; }
    this.drainPromise = this.drain();
  }

  /** Cancels the running turn (`/bot stop`). The queue goes on. Gives false when no turn runs. */
  cancelCurrentTurn(): boolean {
    const turn = this.current;
    if (!turn) return false;
    turn.stop ??= 'admin';
    this.interrupt(turn);
    return true;
  }

  /** Closes an idle process. A running turn keeps its process. */
  async closeIdleProcess(): Promise<boolean> {
    if (this.current || !this.client) return false;
    await this.closeProcess('operator');
    return true;
  }

  /** Ends the turn and the process, and waits (bounded) until the loop is done. The caller made sure that the loop stops (closing, or a bot that is off). */
  async halt(source: StopSource): Promise<void> {
    const turn = this.current;
    if (turn) { turn.stop ??= source; this.interrupt(turn); }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.drainPromise, new Promise<void>((resolve) => { timer = setTimeout(resolve, HALT_WAIT_MS); })]);
    if (timer) clearTimeout(timer);
    await this.closeProcess(source === 'shutdown' ? 'shutdown' : 'operator');
  }

  private interrupt(turn: CurrentTurn): void {
    // The waits of the turn (the image download) end now. The open tool questions end in the database first, so a late answer gets 「此詢問已處理。」.
    turn.abort.abort();
    void this.cancelTurnRequests(turn.turnId).then(() => {
      if (turn.promptActive) this.client?.cancel();
      else if (this.starting) void this.starting.close();
      else void this.closeProcess('operator');
    });
  }

  /**
   * The runner ends a turn (timeout, stop, exit, shutdown): the open permission requests of the turn become `cancelled` in the database,
   * then the waiters of the questions wake with `cancelled`. A late answer finds a decided request.
   */
  private async cancelTurnRequests(turnId: string): Promise<void> {
    // The flag is set before the database write: a question that comes later is refused (see askPermission).
    if (this.current?.turnId === turnId) this.current.requestsCancelled = true;
    try { await cancelOpenPermissionRequestsOfTurn(this.host.deps.pool, turnId); }
    catch (error) { this.host.deps.onError?.(error); }
    for (const requestId of this.turnWaiters) { this.host.permissionWaiters.get(requestId)?.('cancelled'); this.host.permissionWaiters.delete(requestId); }
    this.turnWaiters.clear();
  }

  /** The process ended by itself (also during idle time). The token ends at once and the next turn starts a new process. */
  private handleClientExit(client: AcpClient): void {
    if (this.client !== client) return;
    void this.closeProcess('failed', 'ACP_PROCESS_EXITED').catch((error: unknown) => this.host.deps.onError?.(error));
  }

  // ---- loop ----

  private async drain(): Promise<void> {
    this.draining = true;
    this.clearIdle();
    try {
      for (;;) {
        if (this.host.closing) break;
        const pool = this.host.deps.pool;
        const bot = await getBot(pool, this.botId);
        if (!bot || bot.approval !== 'approved' || !bot.enabled) {
          if (bot) await cancelQueuedTurnsOfBot(pool, this.botId);
          await this.closeProcess('operator');
          break;
        }
        this.idleMs = bot.idleMinutes * 60_000;
        const turn = await claimNextTurn(pool, this.botId);
        if (!turn) break;
        await this.runTurn(bot, turn);
      }
    } catch (error) {
      this.host.deps.onError?.(error);
    } finally {
      this.draining = false;
      // A settings change during the loop: the process closes now that no turn runs.
      if (this.stale && this.client && !this.pendingWake) {
        this.stale = false;
        await this.closeProcess('changed').catch((error: unknown) => this.host.deps.onError?.(error));
      }
      if (this.pendingWake && !this.host.closing) { this.pendingWake = false; this.wake(); }
      else { this.pendingWake = false; this.armIdle(); }
    }
  }

  private clearIdle(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = undefined; }
  }

  private armIdle(): void {
    this.clearIdle();
    if (!this.client || this.host.closing) return;
    this.idleTimer = setTimeout(() => { this.idleTimer = undefined; if (!this.draining) void this.closeProcess('idle'); }, this.idleMs);
    this.idleTimer.unref();
  }

  // ---- one turn ----

  private async runTurn(bot: AcpBotRecord, turn: AcpBotTurnRecord): Promise<void> {
    const host = this.host;
    const pool = host.deps.pool;
    const audit = host.deps.audit;
    const turnMs = bot.turnTimeoutMinutes * 60_000;
    const control: CurrentTurn = { turnId: turn.turnId, stop: undefined, promptActive: false, deadlineAt: Date.now() + turnMs,
      requestsCancelled: false, abort: new AbortController() };
    this.current = control;
    const correlationId = audit?.request('acp_bot_turn', { initiator: 'system', requestId: bot.botId, jobId: turn.turnId });
    let status: 'completed' | 'failed' | 'cancelled' = 'failed';
    let stopReason: string | null = null;
    let storedStopReason: AcpStopReason | null = null;
    let resultText: string | null = null;
    let errorCode: string | null = null;
    let auditError: AuditErrorCode | undefined;
    // At the turn timeout the open tool questions end in the database at once, before the agent answers the cancel.
    const deadline = setTimeout(() => { control.abort.abort(); void this.cancelTurnRequests(turn.turnId); }, turnMs);
    deadline.unref();
    try {
      await this.ensureProcess(bot);
      if (control.stop) throw new AcpError('ACP_CANCELLED', 'The turn was cancelled');
      const client = this.client!;
      const prompt = await this.buildPrompt(turn, control);
      if (control.stop) throw new AcpError('ACP_CANCELLED', 'The turn was cancelled');
      // One deadline for the whole turn: the prompt gets only the time that remains.
      const remaining = control.deadlineAt - Date.now();
      if (remaining <= 0) throw new AcpError('ACP_TURN_TIMEOUT', 'The turn timed out before the prompt');
      control.promptActive = true;
      const result = await client.prompt({
        text: prompt.text,
        ...(prompt.images.length > 0 ? { images: prompt.images } : {}),
        timeoutMs: Math.max(1000, remaining),
        onPermission: (request) => this.askPermission(bot, turn, control, request),
      });
      status = 'completed';
      stopReason = result.stopReason;
      const knownStop = AcpStopReasonSchema.safeParse(result.stopReason);
      storedStopReason = knownStop.success ? knownStop.data : null;
      resultText = limitResultText(result.text);
    } catch (error) {
      // Before any other step: the open tool questions of the turn end.
      await this.cancelTurnRequests(turn.turnId);
      const failure = error instanceof AcpError ? error : new AcpError('ACP_PROTOCOL_ERROR', error instanceof Error ? error.message : 'Unknown error');
      if (control.stop && (failure.baseCode === 'ACP_CANCELLED' || failure.baseCode === 'ACP_PROCESS_EXITED')) {
        status = 'cancelled'; errorCode = 'ACP_CANCELLED'; auditError = 'ACP_CANCELLED';
      } else if (failure.baseCode === 'ACP_CANCELLED') {
        status = 'cancelled'; errorCode = failure.code; auditError = auditCode(failure);
      } else {
        status = 'failed'; errorCode = failure.code; auditError = auditCode(failure);
        this.lastErrorCode = failure.code;
      }
    } finally {
      clearTimeout(deadline);
      control.promptActive = false;
      for (const requestId of this.turnWaiters) { host.permissionWaiters.get(requestId)?.('cancelled'); host.permissionWaiters.delete(requestId); }
      this.turnWaiters.clear();
    }
    // A turn that did not complete leaves the process in an unknown state: the next turn starts a new one.
    if (status !== 'completed') await this.closeProcess(control.stop === 'shutdown' ? 'shutdown' : 'failed', auditError);
    // finishTurn must not lock the bot. When it fails (for example a text that the database refuses), one more try stores a failed turn.
    try {
      await finishTurn(pool, turn.turnId, { status, stopReason: storedStopReason, resultText, errorCode });
    } catch (error) {
      host.deps.onError?.(error);
      status = 'failed'; stopReason = null; storedStopReason = null; resultText = null; errorCode = 'ACP_PROTOCOL_ERROR'; auditError = 'ACP_PROTOCOL_ERROR';
      try { await finishTurn(pool, turn.turnId, { status, stopReason: null, resultText: null, errorCode }); }
      catch (retryError) { host.deps.onError?.(retryError); }
    } finally {
      this.current = undefined;
    }
    // A settings change during the turn: the process closes now (the token ends).
    if (this.stale && this.client && !host.closing) {
      this.stale = false;
      await this.closeProcess('changed').catch((error: unknown) => host.deps.onError?.(error));
    }
    if (correlationId) audit?.complete(correlationId, status === 'completed' ? 'succeeded' : 'failed', auditError ? { errorCode: auditError } : {});
    if (host.closing || control.stop === 'shutdown') return;
    const text = limitLineText(status === 'completed' ? turnReplyText(bot.name, stopReason ?? 'end_turn', resultText ?? '') : turnFailureText(bot.name, errorCode ?? 'ACP_PROTOCOL_ERROR'));
    const sent = await host.sendToAdmin(text, (lineMessageId, accountId) => recordBotMessage(pool, { accountId, lineMessageId, botId: bot.botId, turnId: turn.turnId }));
    if (!sent) host.deps.onError?.(new Error('The ACP bot reply was not sent.'));
  }

  /** Waits for the download for 60 seconds at most. The wait also ends when the turn signal aborts (stop or deadline). */
  private async waitForDownload(attachmentId: string, turnSignal: AbortSignal): Promise<void> {
    const download = this.host.deps.downloadAttachment;
    if (!download || turnSignal.aborted) return;
    const abort = new AbortController();
    const onTurnAbort = (): void => abort.abort();
    turnSignal.addEventListener('abort', onTurnAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(() => { abort.abort(); resolve(); }, DOWNLOAD_WAIT_MS);
      abort.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    try { await Promise.race([download(attachmentId, abort.signal).then(() => undefined, () => undefined), limit]); }
    finally { if (timer) clearTimeout(timer); turnSignal.removeEventListener('abort', onTurnAbort); }
  }

  private async buildPrompt(turn: AcpBotTurnRecord, control: CurrentTurn): Promise<{ text: string; images: Array<{ data: string; mimeType: string }> }> {
    const lines: string[] = [];
    const images: Array<{ data: string; mimeType: string }> = [];
    for (const attachmentId of turn.attachmentIds) {
      if (control.stop) throw new AcpError('ACP_CANCELLED', 'The turn was cancelled');
      let info = await this.host.deps.readAttachment(attachmentId).catch(() => null);
      // An image that is not downloaded yet: request the download and wait (60 seconds at most) before the text line is used.
      if (info && info.kind === 'image' && !info.path && this.agent?.imageSupported === true && this.host.deps.downloadAttachment) {
        await this.waitForDownload(attachmentId, control.abort.signal);
        info = await this.host.deps.readAttachment(attachmentId).catch(() => null);
      }
      const label = info?.name ?? attachmentId;
      if (info && info.kind === 'image' && info.path && this.agent?.imageSupported === true && (info.sizeBytes === null || info.sizeBytes <= IMAGE_MAX_BYTES)) {
        try {
          const bytes = await readFile(info.path);
          if (bytes.length <= IMAGE_MAX_BYTES) {
            images.push({ data: bytes.toString('base64'), mimeType: info.mimeType?.startsWith('image/') ? info.mimeType : IMAGE_MIME[extname(info.path).toLowerCase()] ?? 'image/jpeg' });
            continue;
          }
        } catch { /* The file is not readable: the line below names it. */ }
      }
      lines.push(`[附件：${label}]`);
    }
    return { text: [turn.promptText, ...lines].filter((part) => part !== '').join('\n'), images };
  }

  // ---- permission ----

  private async askPermission(bot: AcpBotRecord, turn: AcpBotTurnRecord, control: CurrentTurn, request: AcpPermissionRequest): Promise<string> {
    const host = this.host;
    const pool = host.deps.pool;
    const audit = host.deps.audit;
    const kind = mapAcpToolKind(request.kind);
    const options: AcpPermissionOption[] = request.options
      .filter((option) => typeof option.optionId === 'string' && option.optionId !== '' && option.optionId.length <= 256
        && ['allow_once', 'allow_always', 'reject_once', 'reject_always'].includes(option.kind))
      .slice(0, OPTIONS_MAX)
      .map((option) => ({ optionId: option.optionId, name: String(option.name ?? '').slice(0, 500), kind: option.kind }));
    const record = (initiator: 'system' | 'user', allowed: boolean): void => {
      audit?.observed('acp_bot_permission', { initiator, requestId: bot.botId, jobId: turn.turnId, resultCode: allowed ? 'allowed' : 'blocked',
        ...(initiator === 'user' ? { reasonCode: 'operator_action' as const } : {}) });
    };
    // A kind in permission_allow takes the allow_once option at once. Without that option the answer is `cancelled`.
    if (bot.permissionAllow.includes(kind)) {
      const allow = options.find((option) => option.kind === 'allow_once');
      record('system', allow !== undefined);
      return allow ? allow.optionId : 'cancelled';
    }
    // The turn ended its questions (stop, timeout, exit, shutdown): a new question is refused.
    if (control.requestsCancelled) { record('system', false); return 'cancelled'; }
    const admin = await host.deps.primaryAdminChat().catch(() => null);
    if (!admin || options.length === 0) { record('system', false); return 'cancelled'; }
    const title = (request.title === '' ? kind : request.title).slice(0, 500);
    const created = await createPermissionRequest(pool, { turnId: turn.turnId, toolCallId: request.toolCallId === '' ? randomUUID() : request.toolCallId.slice(0, 256),
      title, kind, options, accountId: admin.accountId });
    const requestId = created.requestId;
    let waiterResolve: (decision: string) => void = () => undefined;
    const answered = new Promise<string>((resolve) => { waiterResolve = resolve; });
    host.permissionWaiters.set(requestId, waiterResolve);
    this.turnWaiters.add(requestId);
    // The turn can end its questions while the row is written. The row is closed here and the question is not sent.
    if (control.requestsCancelled) {
      await decidePermissionRequest(pool, requestId, 'cancelled').catch(() => null);
      host.permissionWaiters.delete(requestId);
      this.turnWaiters.delete(requestId);
      record('system', false);
      return 'cancelled';
    }
    let stored = false;
    const sent = await host.sendToAdmin(permissionQuestionText(bot.name, title, kind, options), async (lineMessageId) => {
      stored = await setPermissionRequestLineMessageId(pool, requestId, lineMessageId);
    });
    // The admin cannot quote a question that has no message id. The request ends here.
    if (!sent || !stored) {
      await decidePermissionRequest(pool, requestId, 'cancelled');
      host.permissionWaiters.delete(requestId);
      this.turnWaiters.delete(requestId);
      record('system', false);
      return 'cancelled';
    }
    const decision = await answered;
    host.permissionWaiters.delete(requestId);
    this.turnWaiters.delete(requestId);
    // A question that ended by timeout, /bot stop, process exit or shutdown is a system record (source: cancelled), not an admin decision.
    if (decision === 'cancelled') {
      // A row that was written after the database cancel stays open otherwise.
      await decidePermissionRequest(pool, requestId, 'cancelled').catch(() => null);
      record('system', false);
      return 'cancelled';
    }
    const option = options.find((candidate) => candidate.kind === decision);
    record('user', option !== undefined && (decision === 'allow_once' || decision === 'allow_always'));
    return option ? option.optionId : 'cancelled';
  }

  // ---- process ----

  private async ensureProcess(bot: AcpBotRecord): Promise<void> {
    // The process stopped by itself and its exit callback did not run yet: drop it and its token, then start a new one.
    if (this.client?.hasExited) await this.closeProcess('failed', 'ACP_PROCESS_EXITED');
    if (this.client && this.stale) await this.closeProcess('changed');
    this.stale = false;
    // The token must outlive the turn. A process whose token ends before the turn timeout is replaced.
    if (this.client && this.token && Date.now() + bot.turnTimeoutMinutes * 60_000 > this.token.expiresAtMs) await this.closeProcess('idle');
    if (this.client) return;
    await this.startProcess(bot);
  }

  private async startProcess(bot: AcpBotRecord): Promise<void> {
    const host = this.host;
    const pool = host.deps.pool;
    const client = host.deps.createClient?.() ?? new AcpClient();
    let issued: { tokenId: string; token: string; expiresAt: string } | undefined;
    this.starting = client;
    try {
      const mcpServers: AcpHttpMcpServer[] = [];
      if (bot.mcpToolScopes.length > 0) {
        const endpoint = host.deps.mcpEndpoint();
        if (!endpoint) throw new AcpError('ACP_SPAWN_FAILED', 'The local MCP server is not running');
        issued = await issueAcpBotToken(pool, { botId: bot.botId, botName: bot.name, accountScopes: [AGENT_ROLE_SCOPE], toolScopes: bot.mcpToolScopes,
          lifetimeMinutes: bot.idleMinutes + bot.turnTimeoutMinutes });
        mcpServers.push({ type: 'http', name: 'linejs', url: endpoint, headers: [{ name: 'Authorization', value: `Bearer ${issued.token}` }] });
      }
      const agent = await withTimeout((async () => {
        await client.start({ command: bot.command, args: bot.args, cwd: bot.cwd, onExit: () => this.handleClientExit(client) });
        const info = await client.initialize();
        const stored = await getBotSession(pool, bot.botId);
        const opened = await client.openSession({ cwd: bot.cwd, mcpServers, ...(stored ? { resumeSessionId: stored.acpSessionId } : {}) });
        await setBotSession(pool, bot.botId, opened.sessionId, info.loadSession);
        return info;
      })(), START_TIMEOUT_MS);
      this.client = client;
      this.agent = agent;
      this.token = issued ? { tokenId: issued.tokenId, expiresAtMs: Date.parse(issued.expiresAt) } : undefined;
      this.lastErrorCode = null;
      host.deps.audit?.observed('acp_bot_start', { initiator: 'system', requestId: bot.botId });
    } catch (error) {
      await client.close().catch(() => undefined);
      if (issued) await revokeAcpBotToken(pool, issued.tokenId).catch((revokeError: unknown) => host.deps.onError?.(revokeError));
      throw error;
    } finally {
      this.starting = undefined;
    }
  }

  /** Ends the process and revokes its token. The token is revoked at once; the text of it never leaves the memory of this process. */
  async closeProcess(reason: CloseReason, errorCode?: AuditErrorCode): Promise<void> {
    this.clearIdle();
    const client = this.client;
    const token = this.token;
    this.client = undefined;
    this.agent = undefined;
    this.token = undefined;
    // The open tool questions of the running turn end first (database, then waiters).
    if (this.current) await this.cancelTurnRequests(this.current.turnId);
    else {
      for (const requestId of this.turnWaiters) { this.host.permissionWaiters.get(requestId)?.('cancelled'); this.host.permissionWaiters.delete(requestId); }
      this.turnWaiters.clear();
    }
    // The token ends before the process is waited for.
    if (token) await revokeAcpBotToken(this.host.deps.pool, token.tokenId).catch((error: unknown) => this.host.deps.onError?.(error));
    if (client) await client.close().catch(() => undefined);
    if (client) {
      this.host.deps.audit?.observed('acp_bot_stop', { initiator: 'system', requestId: this.botId, reasonCode: REASON_CODES[reason],
        ...(errorCode ? { errorCode } : {}) });
    }
  }
}
