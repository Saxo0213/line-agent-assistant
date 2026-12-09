import { randomUUID } from 'node:crypto';
import { AcpClient, AcpError } from '@line-agent/agent-bridge';
import {
  AcpBotSaveInputSchema, AcpBotTestRequestSchema, acpBotNameKey,
  type AcpAdminPermissionDecision, type AcpBotListItem, type AcpBotRecord, type AcpBotSaveInput, type AcpBotTestInfo,
} from '@line-agent/contracts';
import {
  AcpBotRegistryError, approveBot, cancelQueuedTurnsOfBot, createBot, decidePermissionRequest, deleteBot, findBotByQuotedMessage,
  findPermissionRequestByQuotedMessage, enqueueTurn, getBot, getRoutableBotByName, listBotIdsWithQueuedTurns, listBots, rejectBot, resetRunningTurnsOnStartup,
  revokeAcpBotTokensOfBot, revokeAllAcpBotTokens, updateBot,
} from '@line-agent/database';
import { ACP_BOT_PRINCIPAL } from './agent-line-send-service.js';
import { systemPrefixed } from './line-prompts.js';
import { AcpBotRunner } from './acp-bot/acp-bot-runner.js';
import { parseAtName, parseBotCommand, type AcpBotCommand } from './acp-bot/acp-bot-routing.js';
import {
  ACP_ANSWER_WORDS, AT_NAME_EMPTY_TEXT, BOT_USAGE_TEXT, OPTION_MISSING_TEXT, QUESTION_CLOSED_TEXT, answeredNoticeText, botListText, botNotFoundText, clearedNoticeText,
  queuedNoticeText, stoppedNoticeText, type AcpBotListLine,
} from './acp-bot/acp-bot-texts.js';
import { checkAcpBotPaths, type AcpBotPathProblem } from './acp-bot/paths.js';
import type { AcpBotServiceDeps, AcpRunnerHost } from './acp-bot/types.js';

export type { AcpBotServiceDeps } from './acp-bot/types.js';

/** `initialize` of a test connection gets this long. */
const TEST_TIMEOUT_MS = 20_000;
/** A send that did not leave (LINE is not ready, for example right after the start of the App) is tried again. `unknown` is never tried again. */
const SEND_RETRIES = 6;
const SEND_RETRY_MS = 10_000;

/** What the routing decided for one message of the Primary Admin direct chat (see `route`). */
export type AcpBotRoute =
  | { kind: 'notice'; text: string }
  | { kind: 'answer'; requestId: string; decision: AcpAdminPermissionDecision; botName: string }
  | { kind: 'bot'; botId: string; botName: string; prompt: string }
  | { kind: 'command'; command: AcpBotCommand };

export interface AcpBotRouteInput {
  accountId: string;
  text: string | null;
  replyToMessageId: string | null;
  /** True when the message has an attachment (an image or a file with no text can still be a reply to a bot). */
  hasAttachments: boolean;
}

export interface AcpBotApplyInput {
  inboundMessageId: string;
  attachmentIds: string[];
  /** The text of the message, for the prompt of a quoted reply. */
  text: string;
}

/** What LineService needs from the service. */
export interface AcpBotRouting {
  route(input: AcpBotRouteInput): Promise<AcpBotRoute | null>;
  apply(route: AcpBotRoute, input: AcpBotApplyInput): Promise<void>;
}

export interface AcpBotTestResult { connected: boolean; errorCode: string | null; info: AcpBotTestInfo | null }

/** The content of a bot that a process depends on or a turn reads. A change closes the process. */
const contentKey = (bot: AcpBotRecord): string => JSON.stringify([bot.name, bot.description, bot.command, bot.args, bot.cwd, bot.mcpToolScopes,
  bot.permissionAllow, bot.idleMinutes, bot.turnTimeoutMinutes]);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms).unref(); });

/**
 * ACP external bots (docs/architecture/acp-bots.md): one runner for each bot, the LINE routing of the Primary Admin direct chat, and the
 * operations of the settings page. The runner owns the process, the token and the queue of one bot.
 */
export class AcpBotService implements AcpBotRouting, AcpRunnerHost {
  readonly permissionWaiters = new Map<string, (decision: string) => void>();
  private readonly runners = new Map<string, AcpBotRunner>();
  private isClosing = false;

  constructor(readonly deps: AcpBotServiceDeps) {}

  get closing(): boolean { return this.isClosing; }

  private runner(botId: string): AcpBotRunner {
    let runner = this.runners.get(botId);
    if (!runner) { runner = new AcpBotRunner(botId, this); this.runners.set(botId, runner); }
    return runner;
  }

  // ---- life cycle ----

  /** App start: no process survives a restart. Old tokens end, running turns fail, queued turns go on. */
  async start(): Promise<void> {
    const pool = this.deps.pool;
    await revokeAllAcpBotTokens(pool);
    await resetRunningTurnsOnStartup(pool);
    for (const botId of await listBotIdsWithQueuedTurns(pool)) this.runner(botId).wake();
  }

  /** Cancels the running turns and closes every process. A turn that the shutdown cancels sends no LINE text. */
  async shutdown(): Promise<void> {
    this.isClosing = true;
    for (const waiter of this.permissionWaiters.values()) waiter('cancelled');
    this.permissionWaiters.clear();
    await Promise.allSettled([...this.runners.values()].map((runner) => runner.halt('shutdown')));
  }

  // ---- send ----

  async sendToAdmin(text: string, onMessageSent?: (lineMessageId: string, accountId: string) => Promise<void> | void): Promise<boolean> {
    for (let attempt = 0; attempt <= SEND_RETRIES; attempt += 1) {
      if (this.isClosing) return false;
      try {
        const chat = await this.deps.primaryAdminChat();
        if (chat) {
          const result = await this.deps.sendText({ runId: randomUUID(), target: { accountId: chat.accountId, chatType: 'direct', chatId: chat.chatId }, text,
            principalId: ACP_BOT_PRINCIPAL, ...(onMessageSent ? { onMessageSent: (lineMessageId: string) => onMessageSent(lineMessageId, chat.accountId) } : {}) });
          if (result.status === 'sent') return true;
          if (result.status === 'unknown') return false;
        }
      } catch (error) { this.deps.onError?.(error); }
      if (attempt < SEND_RETRIES) await sleep(SEND_RETRY_MS);
    }
    return false;
  }

  /** Sends a notice and does not wait for it: a send that retries must not hold the serial route chain of LineService. */
  private notice(text: string): void {
    void this.sendToAdmin(systemPrefixed(this.deps.locale ?? 'en', text)).catch((error: unknown) => this.deps.onError?.(error));
  }

  // ---- LINE routing ----

  /**
   * The routing of a message of the Primary Admin in the direct chat. Order: answer to a tool question, quoted bot message, `@名稱`, `/bot`.
   * The call reads only; `apply` runs the effect after the message is stored. Null: the message keeps its route.
   */
  async route(input: AcpBotRouteInput): Promise<AcpBotRoute | null> {
    const pool = this.deps.pool;
    const text = (input.text ?? '').trim();
    if (input.replyToMessageId) {
      const question = await findPermissionRequestByQuotedMessage(pool, input.accountId, input.replyToMessageId);
      if (question && Object.prototype.hasOwnProperty.call(ACP_ANSWER_WORDS, text)) {
        const decision = ACP_ANSWER_WORDS[text]!;
        if (question.decision !== null) return { kind: 'notice', text: QUESTION_CLOSED_TEXT };
        if (!question.options.some((option) => option.kind === decision)) return { kind: 'notice', text: OPTION_MISSING_TEXT };
        return { kind: 'answer', requestId: question.requestId, decision, botName: question.botName };
      }
      const quoted = await findBotByQuotedMessage(pool, input.accountId, input.replyToMessageId);
      if (quoted && (text !== '' || input.hasAttachments)) return { kind: 'bot', botId: quoted.botId, botName: quoted.name, prompt: text };
    }
    if (text === '') return null;
    const at = parseAtName(text);
    if (at) {
      const bot = await getRoutableBotByName(pool, at.name);
      if (!bot) return null;
      // No text after the name and no attachment: no turn, a notice instead. With an attachment the turn has an empty text.
      if (at.prompt === '' && !input.hasAttachments) return { kind: 'notice', text: AT_NAME_EMPTY_TEXT };
      return { kind: 'bot', botId: bot.botId, botName: bot.name, prompt: at.prompt };
    }
    const command = parseBotCommand(text);
    return command ? { kind: 'command', command } : null;
  }

  /** The effect of a route. It sends its notices through the system send path. A failure goes to `onError`. */
  async apply(route: AcpBotRoute, input: AcpBotApplyInput): Promise<void> {
    const pool = this.deps.pool;
    try {
      if (route.kind === 'notice') { this.notice(route.text); return; }
      if (route.kind === 'answer') {
        const decided = await decidePermissionRequest(pool, route.requestId, route.decision);
        if (!decided) { this.notice(QUESTION_CLOSED_TEXT); return; }
        this.permissionWaiters.get(route.requestId)?.(route.decision);
        this.notice(answeredNoticeText(route.botName));
        return;
      }
      if (route.kind === 'bot') {
        const queued = await enqueueTurn(pool, { botId: route.botId, inboundMessageId: input.inboundMessageId, promptText: route.prompt, attachmentIds: input.attachmentIds });
        if (queued.duplicate) return;
        this.runner(route.botId).wake();
        if (queued.position > 0) this.notice(queuedNoticeText(route.botName, queued.position));
        return;
      }
      await this.applyCommand(route.command);
    } catch (error) {
      this.deps.onError?.(error);
    }
  }

  private async applyCommand(command: AcpBotCommand): Promise<void> {
    const pool = this.deps.pool;
    if (command.type === 'usage') { this.notice(BOT_USAGE_TEXT); return; }
    if (command.type === 'list') {
      const bots = await listBots(pool);
      const lines: AcpBotListLine[] = bots.map((bot) => {
        const runner = this.runners.get(bot.botId);
        const state = runner?.state ?? 'stopped';
        return { name: bot.name, approval: bot.approval, enabled: bot.enabled, state, errorCode: state === 'error' ? runner?.lastErrorCode ?? null : null,
          queuedTurns: bot.queuedTurns, openPermissionRequests: bot.openPermissionRequests };
      });
      this.notice(botListText(lines));
      return;
    }
    const key = acpBotNameKey(command.name);
    const bot = (await listBots(pool)).find((candidate) => acpBotNameKey(candidate.name) === key);
    if (!bot) { this.notice(botNotFoundText(command.name)); return; }
    if (command.type === 'stop') {
      this.notice(stoppedNoticeText(bot.name, this.runners.get(bot.botId)?.cancelCurrentTurn() === true));
      return;
    }
    const cleared = await cancelQueuedTurnsOfBot(pool, bot.botId);
    this.notice(clearedNoticeText(bot.name, cleared.length));
  }

  // ---- settings page ----

  async list(): Promise<AcpBotListItem[]> {
    const bots = await listBots(this.deps.pool);
    return bots.map(({ queuedTurns, runningTurns: _running, openPermissionRequests, ...record }) => {
      const runner = this.runners.get(record.botId);
      const state = runner?.state ?? 'stopped';
      return { ...record, runtime: { state, errorCode: state === 'error' ? runner?.lastErrorCode ?? null : null, queuedTurns, openPermissionRequests } };
    });
  }

  /** Adds a bot (`botId` absent) or changes one. A bot that is switched off loses its queued turns and its process. */
  async save(input: AcpBotSaveInput): Promise<AcpBotRecord> {
    const pool = this.deps.pool;
    const { botId, ...fields } = input;
    const manual = { ...fields, description: fields.description ?? null };
    if (!botId) {
      const created = await createBot(pool, manual);
      this.auditSettingsChange(created.botId);
      return created;
    }
    const before = await getBot(pool, botId);
    const updated = await updateBot(pool, botId, manual);
    if (!updated) throw new AcpBotRegistryError('NOT_FOUND', 'No bot with this id.');
    this.auditSettingsChange(botId);
    const runner = this.runners.get(botId);
    if (before?.enabled === true && !updated.enabled) {
      await cancelQueuedTurnsOfBot(pool, botId);
      await runner?.halt('admin');
    } else if (runner && before && contentKey(before) !== contentKey(updated)) {
      // An idle process closes at once (its token ends). A running turn keeps its process; the process closes after that turn.
      await runner.invalidate();
    }
    return updated;
  }

  /** One audit record for each stored content change of a bot (settings page save and `/權限`). */
  private auditSettingsChange(botId: string): void {
    this.deps.audit?.observed('acp_bot_settings_change', { initiator: 'user', requestId: botId, reasonCode: 'operator_action', resultCode: 'allowed' });
  }

  /** The approved bots with their tool scopes and auto-allowed kinds (the `/權限` target list). Pending and rejected bots are not listed. */
  async listApprovedBots(): Promise<Array<Pick<AcpBotRecord, 'botId' | 'name' | 'mcpToolScopes' | 'permissionAllow'>>> {
    const bots = await listBots(this.deps.pool);
    return bots.filter((bot) => bot.approval === 'approved')
      .map(({ botId, name, mcpToolScopes, permissionAllow }) => ({ botId, name, mcpToolScopes, permissionAllow }));
  }

  /**
   * `/權限` for one approved bot: sets the MCP tool scopes and the auto-allowed kinds. The new record goes through the contract schema and
   * `save` (updateBot, audit record, then the idle process closes and its token ends), the same path as the settings page.
   */
  async changeAllowances(botId: string, change: Pick<AcpBotSaveInput, 'mcpToolScopes' | 'permissionAllow'>): Promise<AcpBotRecord> {
    const bot = await getBot(this.deps.pool, botId);
    if (!bot) throw new AcpBotRegistryError('NOT_FOUND', 'No bot with this id.');
    if (bot.approval !== 'approved') throw new AcpBotRegistryError('NOT_APPROVED', 'A bot that is not approved cannot be changed here.');
    const input = AcpBotSaveInputSchema.parse({
      botId, name: bot.name, description: bot.description, command: bot.command, args: bot.args, cwd: bot.cwd,
      mcpToolScopes: change.mcpToolScopes, permissionAllow: change.permissionAllow,
      idleMinutes: bot.idleMinutes, turnTimeoutMinutes: bot.turnTimeoutMinutes, enabled: bot.enabled,
    });
    return this.save(input);
  }

  /**
   * Deletes a bot. Order: switch it off in the database (the queue loop stops), cancel the queued turns, halt the runner, delete the row
   * (this also ends the tokens). The turns stay.
   */
  async remove(botId: string): Promise<boolean> {
    const pool = this.deps.pool;
    const bot = await getBot(pool, botId);
    if (bot?.enabled) await updateBot(pool, botId, { ...bot, enabled: false });
    await cancelQueuedTurnsOfBot(pool, botId);
    const runner = this.runners.get(botId);
    if (runner) await runner.halt('admin');
    const deleted = await deleteBot(pool, botId);
    await revokeAcpBotTokensOfBot(pool, botId);
    this.runners.delete(botId);
    return deleted;
  }

  /** Cancels the running turn, or closes an idle process. The queue goes on. */
  async stop(botId: string): Promise<boolean> {
    const runner = this.runners.get(botId);
    if (!runner) return false;
    return runner.cancelCurrentTurn() || await runner.closeIdleProcess();
  }

  async approve(botId: string): Promise<AcpBotRecord> {
    const bot = await approveBot(this.deps.pool, botId);
    await this.runners.get(botId)?.invalidate();
    return bot;
  }

  async reject(botId: string): Promise<AcpBotRecord> {
    return rejectBot(this.deps.pool, botId);
  }

  /** Starts the command, runs `initialize` only and closes it. It gives the agent information, or the error code. */
  async test(input: { command: string; args: string[]; cwd: string }): Promise<AcpBotTestResult> {
    const parsed = AcpBotTestRequestSchema.safeParse(input);
    if (!parsed.success) return { connected: false, errorCode: 'ACP_BOT_INVALID', info: null };
    const problem: AcpBotPathProblem | null = await checkAcpBotPaths(parsed.data);
    if (problem) return { connected: false, errorCode: `ACP_BOT_${problem}`, info: null };
    const client = this.deps.createClient?.() ?? new AcpClient();
    let timer: NodeJS.Timeout | undefined;
    try {
      const deadline = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new AcpError('ACP_TURN_TIMEOUT', 'The agent did not answer in time')), TEST_TIMEOUT_MS); });
      const agent = await Promise.race([(async () => { await client.start(parsed.data); return client.initialize(); })(), deadline]);
      return { connected: true, errorCode: null, info: {
        agentName: agent.title ?? agent.name ?? null, agentVersion: agent.version ?? null, loadSession: agent.loadSession, imageSupported: agent.imageSupported,
        authMethods: agent.authMethods.map((method) => ({ id: String(method.id ?? method.name ?? ''), name: typeof method.name === 'string' ? method.name : null })),
      } };
    } catch (error) {
      return { connected: false, errorCode: error instanceof AcpError ? error.code : 'ACP_PROTOCOL_ERROR', info: null };
    } finally {
      if (timer) clearTimeout(timer);
      await client.close().catch(() => undefined);
    }
  }
}
