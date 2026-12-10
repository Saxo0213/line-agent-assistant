import { randomUUID } from 'node:crypto';
import { AgentExtensionsError } from '@line-agent/database';
import type { LineWorkerEvent, ReplyConversationKey } from '@line-agent/contracts';
import { EXTENSION_COMMAND_PRINCIPAL, type SystemTextInput, type SystemTextResult } from './agent-line-send-service.js';
import { systemPrefixed } from './line-prompts.js';
import { asciiText, EXPIRED_NOTICE_MS, isDone, isNumbersOnly, parseSelection, PENDING_TTL_MS } from './permission-command.js';

/**
 * `/擴充` (docs/design/mcp-extension-chat-scope.md section 6): the Primary Administrator binds the MCP extensions to the chat
 * that the command is sent in. `usage` is a malformed command. The reply goes through the same system reply path as `/folder`.
 */
export type ExtensionCommand =
  | { type: 'extension'; action: 'list' | 'off' | 'usage' }
  | { type: 'extension'; action: 'toggle'; numbers: number[] }
  /** `/擴充 確認 <名稱>`: the Primary Admin confirms one MCP server that the Agent saved (docs/architecture/agent-mcp-extensions.md). */
  | { type: 'extension'; action: 'confirm'; name: string };

/** The reply instructions under every list. The one shared text of the dialogue. */
const EXTENSION_USAGE_BLOCK = [
  '回覆編號切換載入（可多選，如 1 3）',
  '回覆 off 全部解除',
  '回覆 0 或「完成」結束（2 分鐘內有效）',
].join('\n');

export const EXTENSION_COMMAND_TEXT = {
  usage: EXTENSION_USAGE_BLOCK,
  none: '尚未啟用任何擴充',
  failed: '擴充設定失敗，請稍後再試',
  limit: '此擴充已達可載入的聊天室數量上限',
  done: '已結束擴充設定',
  expired: '擴充設定已逾時，請重新輸入 /擴充',
  ended: '擴充設定已結束，請重新輸入 /擴充',
  changed: '擴充清單已變更，請依新清單回覆',
  range: (count: number) => `編號超出範圍，請輸入 1${count > 1 ? `-${count}` : ''}`,
  list: (rows: ReadonlyArray<{ name: string; loaded: boolean }>) =>
    ['本聊天室的擴充：', ...rows.map((row, index) => `${index + 1}. ${row.name} — ${row.loaded ? '已載入' : '未載入'}`),
      '', EXTENSION_USAGE_BLOCK].join('\n'),
} as const;

/**
 * Parses `/擴充`, `/ex`, `/ext`, `/extension` with no argument, a list of numbers or `off` (already trimmed, mention removed).
 * The command word is not case sensitive. Anything else after the command word is `usage`. Another first word is not an extension command.
 */
export function parseExtensionCommand(text: string): ExtensionCommand | null {
  const match = /^\/(?:擴充|ex|ext|extension)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  const argument = (match[1] ?? '').trim();
  if (argument === '') return { type: 'extension', action: 'list' };
  if (/^off$/i.test(argument)) return { type: 'extension', action: 'off' };
  const confirmation = /^(?:確認|confirm)\s+(\S{1,64})$/i.exec(argument);
  if (confirmation) return { type: 'extension', action: 'confirm', name: confirmation[1]!.toLowerCase() };
  if (!/^\d{1,9}(?:\s+\d{1,9})*$/.test(argument)) return { type: 'extension', action: 'usage' };
  return { type: 'extension', action: 'toggle', numbers: [...new Set(argument.split(/\s+/).map(Number))] };
}

/** The binding operations of the extension repository (through AgentExtensionsService). */
export interface ExtensionCommandStore {
  chatServers(key: { accountId: string; chatType: string; chatId: string }): Promise<Array<{ id: string; name: string; loaded: boolean }>>;
  toggleChat(key: { accountId: string; chatType: string; chatId: string }, serverId: string, actor: string): Promise<boolean>;
  clearChat(key: { accountId: string; chatType: string; chatId: string }, actor: string): Promise<string[]>;
}

/** The confirmation of an Agent-saved MCP server (AgentMcpRegistrationService). Returns the reply text. */
export interface ExtensionConfirmations {
  confirmByCommand(name: string, actor: string): Promise<string>;
}

export interface ExtensionCommandServiceOptions {
  store: ExtensionCommandStore;
  /** The confirmation of `/擴充 確認`. Absent: the command answers with the usage text. */
  confirmations?: ExtensionConfirmations;
  sendSystemText(input: SystemTextInput): Promise<SystemTextResult>;
  /** The app locale of the system prefix of the replies (default en). */
  locale?: string;
  onError?(error: unknown): void;
  now?: () => number;
}

type Envelope = Extract<LineWorkerEvent, { type: 'batch' }>['envelopes'][number];
/**
 * The dialogue of one (accountId, chatId). `serverIds` are the servers of the list that was sent, in list order.
 * An entry is armed only after its list reply was confirmed sent.
 */
type Pending = { id: number; armed: boolean; expiresAt: number; serverIds: string[];
  /** When the `/擴充` command opened the dialogue. A message sent before this (a replay) has no effect on the dialogue. */
  openedAt: number;
  /** The message ids that the runner already handled against this entry (the newest HANDLED_LIMIT). A replay of one of them has no effect. */
  handledIds: string[] };
const HANDLED_LIMIT = 32;
/** True when the message was sent after the dialogue opened; a missing or bad time counts as before. */
const sentAfterOpen = (envelope: { occurredAt: string }, pending: Pending): boolean => {
  const sentAt = Date.parse(envelope.occurredAt);
  return Number.isFinite(sentAt) && sentAt >= pending.openedAt;
};
/**
 * The chats whose dialogue one batch routing pass already ended (a `clear`, an `expired` notice or a done word). The caller creates
 * one set per pass; later messages of the same chat in that pass route normally. The stored entry changes only in the runner.
 */
export type ExtensionRoutingPass = Set<string>;
export type ExtensionTicket =
  /** A numbers-only, `off` or end-word reply of the Primary Admin while the dialogue is open. `serverIds` is the list the reply refers to. */
  | { kind: 'reply'; pendingId: number; serverIds: string[] }
  /** Any other text, a slash command or a mention: the dialogue ends without a reply and the message is routed as before. */
  | { kind: 'clear'; pendingId: number }
  /** A numbers-only reply shortly after the dialogue expired: answered with the expiry notice. */
  | { kind: 'expired'; pendingId: number };
type Work =
  | { type: 'command'; key: ReplyConversationKey; actor: string; command: ExtensionCommand; settle: () => void }
  | { type: 'ticket'; key: ReplyConversationKey; actor: string; envelope: Envelope; ticket: ExtensionTicket; settle: () => void };

const PENDING_LIMIT = 64;
const CHAT_QUEUE_LIMIT = 4;
const GLOBAL_QUEUE_LIMIT = 64;
const chatKey = (key: { accountId: string; chatId: string }): string => `${key.accountId}\0${key.chatId}`;
/** A server that a chat may load: its name has no `__` and does not end with `_` (the same rule as `resolveForRun`). */
const isChatEligible = (name: string): boolean => !name.includes('__') && !name.endsWith('_');
const isOff = (text: string): boolean => /^off$/i.test(asciiText(text.trim()));

/** True when the message belongs to the `/擴充` dialogue and must not reach an Agent or the auto-reply. */
export const extensionTicketClaimed = (ticket: ExtensionTicket | null): boolean => ticket?.kind === 'reply' || ticket?.kind === 'expired';

/**
 * `/擴充` for the Primary Administrator, with a 2-minute selection dialogue per chat (the same model as `/權限`).
 * classify() only reads the dialogue state while a batch is routed. handleCommand() and enqueue() are called for admitted
 * messages only, in order; one runner per chat then owns every state transition. Per chat 4 and overall 64 items
 * (in-flight included) are kept; more are dropped without a reply or write.
 */
export class ExtensionCommandService {
  private readonly pending = new Map<string, Pending>();
  private readonly queues = new Map<string, Work[]>();
  private readonly runners = new Map<string, Promise<void>>();
  private readonly abort = new AbortController();
  private readonly now: () => number;
  private queued = 0;
  private nextId = 1;

  constructor(private readonly options: ExtensionCommandServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  private get closed(): boolean { return this.abort.signal.aborted; }

  /** True while an armed dialogue of the chat is open or expired less than 10 minutes ago: the sender check of a group must run. */
  hasDialogue(key: { accountId: string; chatId: string }): boolean {
    const pending = this.pending.get(chatKey(key));
    return !this.closed && !!pending && pending.armed && this.now() - pending.expiresAt <= EXPIRED_NOTICE_MS;
  }

  /**
   * A message that the `/權限` dialogue claimed ends an open `/擴充` dialogue of the same chat (the newest dialogue owns the numbers).
   * The message stays claimed by `/權限`; this ticket only deletes the entry.
   */
  clearTicket(envelope: Envelope, isPrimaryAdmin: boolean, pass: ExtensionRoutingPass): ExtensionTicket | null {
    if (this.closed || !isPrimaryAdmin || envelope.ingestion.source !== 'live') return null;
    const id = chatKey(envelope);
    const pending = this.pending.get(id);
    if (!pending || pass.has(id) || !sentAfterOpen(envelope, pending) || pending.handledIds.includes(envelope.messageId)) return null;
    pass.add(id);
    return { kind: 'clear', pendingId: pending.id };
  }

  /** The dialogue ticket of a live text of the Primary Admin (the strict `/folder` decision), or null when no armed dialogue concerns it. */
  classify(envelope: Envelope, isPrimaryAdmin: boolean, pass: ExtensionRoutingPass): ExtensionTicket | null {
    if (this.closed || !isPrimaryAdmin || envelope.ingestion.source !== 'live' || envelope.kind !== 'text' || envelope.text === null) return null;
    const id = chatKey(envelope);
    const pending = this.pending.get(id);
    if (!pending || !pending.armed || pass.has(id) || !sentAfterOpen(envelope, pending) || pending.handledIds.includes(envelope.messageId)) return null;
    const text = envelope.text.trim();
    const command = text.startsWith('/') || envelope.mentionIds.length > 0;
    if (pending.expiresAt <= this.now()) {
      if (command || this.now() - pending.expiresAt > EXPIRED_NOTICE_MS || !isNumbersOnly(text)) return null;
      // Only the first numbers-only message after expiry in this pass gets the notice.
      pass.add(id);
      return { kind: 'expired', pendingId: pending.id };
    }
    if (command || !(isDone(text) || isOff(text) || isNumbersOnly(text))) {
      // Later messages of this routing pass see the dialogue as ended.
      pass.add(id);
      return { kind: 'clear', pendingId: pending.id };
    }
    // A done word ends the dialogue: later messages of this routing pass route normally.
    if (isDone(text)) pass.add(id);
    return { kind: 'reply', pendingId: pending.id, serverIds: pending.serverIds };
  }

  /** Runs `/擴充` in the order of the chat. The promise settles when the command finished or was dropped. */
  handleCommand(key: ReplyConversationKey, actor: string, command: ExtensionCommand): Promise<void> {
    return new Promise((settle) => { if (!this.push({ type: 'command', key, actor, command, settle })) settle(); });
  }

  /** Queues the dialogue effect of an admitted message. Synchronous; never sends or waits. */
  enqueue(envelope: Envelope, ticket: ExtensionTicket): void {
    const key: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
    this.push({ type: 'ticket', key, actor: envelope.senderId, envelope, ticket, settle: () => undefined });
  }

  /** Stops admission, drops the items that did not start and waits for the items in flight. No reply is sent after this began. */
  async close(): Promise<void> {
    this.abort.abort();
    this.pending.clear();
    for (const queue of this.queues.values()) for (const work of queue.splice(1)) { this.queued -= 1; work.settle(); }
    await Promise.allSettled([...this.runners.values()]);
  }

  private push(work: Work): boolean {
    if (this.closed) return false;
    const id = chatKey(work.key);
    const queue = this.queues.get(id) ?? [];
    if (queue.length >= CHAT_QUEUE_LIMIT || this.queued >= GLOBAL_QUEUE_LIMIT) return false;
    queue.push(work);
    this.queued += 1;
    this.queues.set(id, queue);
    if (!this.runners.has(id)) this.runners.set(id, this.drain(id, queue));
    return true;
  }

  private async drain(id: string, queue: Work[]): Promise<void> {
    await Promise.resolve(); // Let push() register this runner before it can finish.
    try {
      while (!this.closed && queue.length) {
        const work = queue[0]!;
        try { await this.run(work); } catch (error) { this.options.onError?.(error); }
        queue.shift();
        this.queued -= 1;
        work.settle();
      }
    } finally {
      for (const work of queue.splice(0)) { this.queued -= 1; work.settle(); }
      if (this.queues.get(id) === queue) this.queues.delete(id);
      this.runners.delete(id);
    }
  }

  private async run(work: Work): Promise<void> {
    if (this.closed) return;
    const id = chatKey(work.key);
    // A replay of this message is not classified again against the current entry (a refresh entry keeps the list).
    if (work.type === 'ticket') {
      const current = this.pending.get(id);
      if (current && !current.handledIds.includes(work.envelope.messageId)) {
        current.handledIds.push(work.envelope.messageId);
        if (current.handledIds.length > HANDLED_LIMIT) current.handledIds.splice(0, current.handledIds.length - HANDLED_LIMIT);
      }
    }
    // A clear deletes only the entry that it was classified against; an entry that open() created later stays.
    if (work.type === 'ticket' && work.ticket.kind === 'clear') { if (this.pending.get(id)?.id === work.ticket.pendingId) this.pending.delete(id); return; }
    if (work.type === 'ticket' && work.ticket.kind === 'expired') {
      if (this.pending.get(id)?.id !== work.ticket.pendingId) return;
      this.pending.delete(id);
      await this.notify(work.key, EXTENSION_COMMAND_TEXT.expired);
      return;
    }
    try {
      if (work.type === 'command') await this.command(work.key, work.actor, work.command);
      else if (work.ticket.kind === 'reply') await this.answer(work.key, work.actor, (work.envelope.text ?? '').trim(), work.ticket);
    } catch (error) {
      if (this.closed) return;
      this.options.onError?.(error);
      await this.notify(work.key, error instanceof AgentExtensionsError && error.code === 'LIMIT' ? EXTENSION_COMMAND_TEXT.limit : EXTENSION_COMMAND_TEXT.failed);
    }
  }

  private async list(key: ReplyConversationKey): Promise<Array<{ id: string; name: string; loaded: boolean }>> {
    return (await this.options.store.chatServers(key)).filter((row) => isChatEligible(row.name));
  }

  /** `/擴充`, `/擴充 off`, `/擴充 <n…>`: the command changes the bindings by the current list, then opens the dialogue. */
  private async command(key: ReplyConversationKey, actor: string, command: ExtensionCommand): Promise<void> {
    const store = this.options.store;
    // A confirmation does not open the selection dialogue: it answers once. The sender is the Primary Admin (checked when the command was routed).
    if (command.action === 'confirm') {
      if (!this.options.confirmations) { await this.notify(key, EXTENSION_COMMAND_TEXT.usage); return; }
      const reply = await this.options.confirmations.confirmByCommand(command.name, actor);
      if (!this.closed) await this.notify(key, reply);
      return;
    }
    if (command.action === 'off') {
      if (this.closed) return;
      await store.clearChat(key, actor);
    }
    if (command.action === 'toggle') {
      const rows = await this.list(key);
      // Check every number first: one bad number changes nothing.
      if (rows.length && command.numbers.some((number) => number < 1 || number > rows.length)) {
        await this.open(key, `${EXTENSION_COMMAND_TEXT.range(rows.length)}\n\n`);
        return;
      }
      for (const number of command.numbers) {
        if (this.closed) return;
        if (rows[number - 1]) await store.toggleChat(key, rows[number - 1]!.id, actor);
      }
    }
    await this.open(key, '');
  }

  /** A claimed reply. `serverIds` is the list that the reply refers to, so a changed server list never toggles the wrong server. */
  private async answer(key: ReplyConversationKey, actor: string, text: string,
    ticket: Extract<ExtensionTicket, { kind: 'reply' }>): Promise<void> {
    const id = chatKey(key);
    const pending = this.pending.get(id);
    const serverIds = ticket.serverIds;
    // The reply applies only to the dialogue entry that it was classified against.
    if (!pending || pending.id !== ticket.pendingId || !pending.armed) { await this.notify(key, EXTENSION_COMMAND_TEXT.ended); return; }
    if (isDone(text)) { this.pending.delete(id); await this.notify(key, EXTENSION_COMMAND_TEXT.done); return; }
    if (isOff(text)) {
      if (this.closed) return;
      await this.options.store.clearChat(key, actor);
      await this.open(key, '', pending);
      return;
    }
    const selection = parseSelection(text, serverIds.length, [], true);
    if (selection?.kind !== 'items') {
      // The dialogue stays open with the same list.
      pending.expiresAt = this.now() + PENDING_TTL_MS;
      await this.notify(key, EXTENSION_COMMAND_TEXT.range(serverIds.length));
      return;
    }
    const current = new Set((await this.list(key)).map((row) => row.id));
    const picked = selection.indexes.map((index) => serverIds[index]!);
    if (picked.some((serverId) => !current.has(serverId))) { await this.open(key, `${EXTENSION_COMMAND_TEXT.changed}\n\n`, pending); return; }
    for (const serverId of picked) {
      if (this.closed) return;
      await this.options.store.toggleChat(key, serverId, actor);
    }
    await this.open(key, '', pending);
  }

  /**
   * Sends the list and opens the dialogue entry.
   * A `/擴充` command creates a new entry (new id) that is armed only after the list was confirmed sent.
   * A reply of the dialogue gives its own `existing` entry, which an earlier confirmed list already armed: the refresh keeps the same id
   * and `armed`, and sets the new `serverIds` and expiry, so later replies (of this batch or of a batch routed during the send)
   * still apply. A confirmed send sets the expiry again; a failed send leaves the entry as it is, and it expires by its time.
   */
  private async open(key: ReplyConversationKey, prefix: string, existing?: Pending): Promise<void> {
    // A new entry accepts only messages sent from now on; a refresh entry keeps its own `openedAt`.
    const openedAt = this.now();
    const id = chatKey(key);
    const rows = await this.list(key);
    if (this.closed) return;
    if (!rows.length) { this.pending.delete(id); await this.notify(key, `${prefix}${EXTENSION_COMMAND_TEXT.none}`); return; }
    const serverIds = rows.map((row) => row.id);
    let entry: Pending;
    if (existing) {
      entry = existing;
      entry.serverIds = serverIds;
      entry.expiresAt = this.now() + PENDING_TTL_MS;
    } else entry = { id: this.nextId++, armed: false, expiresAt: this.now() + PENDING_TTL_MS, serverIds, openedAt, handledIds: [] };
    this.pending.delete(id);
    this.pending.set(id, entry);
    if (this.pending.size > PENDING_LIMIT) {
      const now = this.now();
      for (const [other, item] of this.pending) if (other !== id && now - item.expiresAt > EXPIRED_NOTICE_MS) this.pending.delete(other);
    }
    while (this.pending.size > PENDING_LIMIT) this.pending.delete(this.pending.keys().next().value!);
    if (!await this.notify(key, `${prefix}${EXTENSION_COMMAND_TEXT.list(rows)}`) || this.closed || this.pending.get(id) !== entry) return;
    entry.armed = true;
    entry.expiresAt = this.now() + PENDING_TTL_MS;
  }

  /** True only for a confirmed `sent` result. */
  private async notify(key: ReplyConversationKey, text: string): Promise<boolean> {
    if (this.closed) return false;
    // `/擴充` is not a thread command (no system text goes to a thread).
    if (key.chatType === 'thread') return false;
    try {
      const result = await this.options.sendSystemText({ runId: randomUUID(), principalId: EXTENSION_COMMAND_PRINCIPAL,
        target: { accountId: key.accountId, chatType: key.chatType, chatId: key.chatId }, text: systemPrefixed(this.options.locale ?? 'en', text),
        signal: this.abort.signal });
      return !this.closed && result.status === 'sent';
    } catch (error) { this.options.onError?.(error); return false; }
  }
}
