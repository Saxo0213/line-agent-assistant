import { randomUUID } from 'node:crypto';
import { ACP_BOT_OFFERED_TOOL_NAMES, ACP_PERMISSION_KINDS, AGENT_PERMISSIONS, diagnosticFailure, type AcpPermissionKind, type AgentPermissionId, type SafeDiagnostic } from '@line-agent/contracts';
import type { AgentExecutionLevel, LineWorkerCommand, LineWorkerEvent } from '@line-agent/contracts';
import { AgentPermissionError, type AgentPermissionRepository } from '@line-agent/database';
import type { RoomAutomationTransport } from './room-automation.js';
import type { Locale } from '../../locale.js';
import { linePrompt, systemPrefixed, type LinePromptKey } from './line-prompts.js';
import { PERMISSION_COMMAND_PATTERN } from './trigger-router.js';

type Envelope = Extract<LineWorkerEvent, { type: 'batch' }>['envelopes'][number];
type SendTextCommand = Extract<LineWorkerCommand, { type: 'sendText' }>;
type PermissionState = Awaited<ReturnType<AgentPermissionRepository['getState']>>;
/** The same transport object the facade gives RoomAutomationService. */
export type PermissionCommandTransport = RoomAutomationTransport;
/**
 * One pending question per (accountId, chatId). An entry is armed only after its prompt reply was confirmed
 * sent, so a message classified before the user could have seen the question is never claimed.
 * A choose entry's policyVersion stays null until its list read succeeded; it is armed only after that.
 */
type Base = { id: number; armed: boolean; expiresAt: number; invalid: number };
type ChoosePending = Base & { stage: 'choose'; policyVersion: number | null };
type ConfirmPending = Base & { stage: 'confirm'; policyVersion: number; level: AgentExecutionLevel };
type GroupRef = { chatType: 'group' | 'room' | 'community'; chatId: string; title: string };
type PersonRef = { mid: string; name: string };
type BotRef = { botId: string; name: string };
type TargetEntry = ({ kind: 'group' } & GroupRef) | ({ kind: 'person' } & PersonRef) | ({ kind: 'bot' } & BotRef);
/** The ACP bot operations of the `/權限` dialogue (AcpBotService). Only approved bots are listed. */
export type PermissionAcpBots = {
  listApprovedBots(): Promise<Array<{ botId: string; name: string; mcpToolScopes: string[]; permissionAllow: AcpPermissionKind[] }>>;
  changeAllowances(botId: string, change: { mcpToolScopes: string[]; permissionAllow: AcpPermissionKind[] }): Promise<unknown>;
};
/** One numbered item of a bot list: an MCP tool or an auto-allowed kind of tool. `on` is the value that the user saw. */
type BotItem = { group: 'tool' | 'kind'; id: string; label: string; on: boolean };
/**
 * The capability list of one ACP bot. `items` is the snapshot that the user saw (only the rows that were really sent); each write is checked
 * against it. `hiddenScopes` are the tools that the bot has and the list did not show; a write keeps them.
 */
type BotPending = Base & { stage: 'bot'; bot: BotRef; items: BotItem[]; hiddenScopes: string[]; changed: number };
/** A selection that turns an item on waits here; the whole selection is applied together or not at all. */
type BotConfirmPending = Base & { stage: 'botConfirm'; bot: BotRef; items: BotItem[]; hiddenScopes: string[]; toggled: number[]; changed: number };
/** Step 1: the numbered target list. `targets` holds only the rows that were really sent (item 1 is the level dialogue). */
type TargetPending = Base & { stage: 'target'; targets: TargetEntry[] };
/** Step 2: the whitelisted persons of one group. */
type PersonPending = Base & { stage: 'person'; group: GroupRef; people: PersonRef[] };
type CapSubject = PersonRef & { chatType: 'group' | 'room' | 'community' | 'direct'; chatId: string; scope: string };
/**
 * Step 3: the capability list of one or more persons of the same chat. `values` and `versions` are the snapshot that the user
 * saw: per item, true (all picked persons have it), false (none) or null (mixed); `versions[item][person]` guards each write.
 * `current[item][person]` is the effective value of each person, so a toggle writes only the persons that change.
 */
type CapsPending = Base & { stage: 'caps'; subjects: CapSubject[]; values: Array<boolean | null>; versions: number[][]; current: boolean[][]; changed: number };
/** The group admin role is one more item after the catalog items; it is shown only for a group or room subject. */
const GROUP_ADMIN_TOGGLE = 'group_admin';
type Toggle = { permission: AgentPermissionId | typeof GROUP_ADMIN_TOGGLE; effect: 'ALLOW' | 'DENY'; label: string;
  writes: Array<{ subject: CapSubject; expectedVersion: number }> };
type CapConfirmPending = Base & { stage: 'capConfirm'; subjects: CapSubject[]; toggles: Toggle[]; riskyLabels: string[]; changed: number };
type Pending = ChoosePending | ConfirmPending | TargetPending | PersonPending | CapsPending | CapConfirmPending | BotPending | BotConfirmPending;
type Queued = { envelope: Envelope; ticket: PermissionTicket };
export type PermissionTicket =
  | { kind: 'list' }
  | { kind: 'reply'; pendingId: number }
  | { kind: 'clear'; pendingId: number }
  /** An unreadable reply while a dialogue is open: claimed, answered with one line, the stage stays open. */
  | { kind: 'invalid'; pendingId: number }
  /** A numbers-only reply shortly after a dialogue expired: claimed and answered with the expiry notice. */
  | { kind: 'expired'; pendingId: number };
export type PermissionCommandOptions = {
  onDiagnostic?: (diagnostic: SafeDiagnostic) => void;
  now?: () => number;
  onPolicyChanged?: () => void;
  /** Called after at least one allowlist capability rule was written, so an open Settings page can reload. */
  onPermissionsChanged?: () => void;
  locale?: Locale | string;
  /** The member mids of one group or room. When it is missing or it fails, the group has no members. */
  groupMembers?: (key: { accountId: string; chatType: 'group' | 'room'; chatId: string }) => Promise<ReadonlySet<string>>;
  /** The ACP bot service. A getter, because the service is built after this one. When it is missing or fails, no bot is listed. */
  acpBots?: () => PermissionAcpBots | undefined;
  /**
   * The community chats with at least one grant row or a Primary Admin mark, each with its ACTIVE members (member MID p..., name).
   * Grants are set in the App only; this dialogue changes the capability rules of a granted member. When it is missing or fails, no community is listed.
   */
  communityChats?: (accountId: string) => Promise<Array<{ chatId: string; title: string; members: Array<{ memberMid: string; name: string }> }>>;
};

/** LINE accepts 5000 characters per text; the lists stay below this and say how many rows were left out. */
const LIST_TEXT_LIMIT = 4500;
const NAME_LIMIT = 80;
const NOTE_RESERVE = 120;
export const PENDING_TTL_MS = 120_000;
/** A numbers-only reply this soon after expiry gets the expiry notice. The memory is the pending map itself, bounded by PENDING_LIMIT. */
export const EXPIRED_NOTICE_MS = 600_000;
const INVALID_LIMIT = 3;
const INVALID_ECHO_LIMIT = 20;
const CAP_NAMES_LIMIT = 60;
const PENDING_LIMIT = 64;
const CHAT_QUEUE_LIMIT = 4;
const GLOBAL_QUEUE_LIMIT = 64;
const levels: readonly AgentExecutionLevel[] = ['read_only', 'workspace_write', 'trust', 'full'];
const promptKeys: Record<AgentExecutionLevel, 'permissionReadOnly' | 'permissionWorkspaceWrite' | 'permissionTrust' | 'permissionFull'> = {
  read_only: 'permissionReadOnly', workspace_write: 'permissionWorkspaceWrite', trust: 'permissionTrust', full: 'permissionFull',
};
/** The local workspace permission (files and commands on this computer) is a major permission: Settings only, never this dialogue. */
const SETTINGS_ONLY_CAPABILITY: AgentPermissionId = 'agent.local_tools';
type DialogueCapability = Exclude<AgentPermissionId, typeof SETTINGS_ONLY_CAPABILITY>;
const capabilityKeys: Record<DialogueCapability, LinePromptKey> = {
  'records.query_current_chat': 'permissionCapCurrentChat',
  'records.query_all_chats': 'permissionCapAllChats',
  'chat_folder.read': 'permissionCapFolderRead',
  'chat_folder.write': 'permissionCapFolderWrite',
  'project_folder.read': 'permissionCapProjectFolderRead',
  'project_folder.write': 'permissionCapProjectFolderWrite',
};
/** The catalog entries that the dialogue lists, in catalog order. */
const dialogueCapabilities = AGENT_PERMISSIONS.filter((entry) => entry.id !== SETTINGS_ONLY_CAPABILITY);
/** Turning this ON widens what the Agent can write, so it needs a confirmation. */
const riskyCapabilities: ReadonlySet<AgentPermissionId> = new Set<AgentPermissionId>(['project_folder.write']);
const doneWords: ReadonlySet<string> = new Set(['0', '完成', 'done', '結束', '完了', '완료', '取消', 'cancel']);
const keyOf = (envelope: Envelope) => `${envelope.accountId}\0${envelope.chatId}`;
const isCommand = (text: string) => PERMISSION_COMMAND_PATTERN.test(text);
export const isConfirmation = (text: string) => text === '確認' || text === '是' || /^(?:yes|[yｙＹ])$/i.test(text);
/** Full-width ASCII (U+FF01-FF5E) and the ideographic space become plain ASCII. */
export const asciiText = (text: string) => text.replace(/[！-～]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xFEE0)).replace(/　/g, ' ');
export const isDone = (text: string) => doneWords.has(asciiText(text.trim()).toLowerCase());
const SELECTION_TEXT_LIMIT = 200;
const RANGE_DASHES = '\\-~–—‐‑−';
const rangeToken = new RegExp(`^\\d{1,4}(?:[${RANGE_DASHES}]\\d{1,4})?$`);
const rangeSplit = new RegExp(`[${RANGE_DASHES}]`);
const numbersOnly = new RegExp(`^[\\d\\s,、${RANGE_DASHES}]+$`);
/** A reply that has only numbers, ranges and their separators (after full-width conversion). */
export const isNumbersOnly = (text: string) => { const value = asciiText(text.trim()); return /\d/.test(value) && numbersOnly.test(value); };
type Selection = { kind: 'done' } | { kind: 'items'; indexes: number[] };
/** One entry by exact name, else by the one entry whose name contains the text (case-insensitive); -1 when none or ambiguous. */
const findName = (query: string, names: readonly string[]): number => {
  const needle = query.toLowerCase();
  const folded = names.map((name) => asciiText(name).toLowerCase());
  const exact = folded.flatMap((name, index) => name === needle ? [index] : []);
  if (exact.length) return exact.length === 1 ? exact[0]! : -1;
  const partial = folded.flatMap((name, index) => name && name.includes(needle) ? [index] : []);
  return partial.length === 1 ? partial[0]! : -1;
};
/**
 * The one parser of every numbered stage. Accepts end words, `全部`/`all`, numbers, ranges (2-3, 2~3) and names,
 * separated by space, comma or 、. Indexes are zero-based, ascending and unique. A stage with `multi` false
 * accepts exactly one item. Returns null for an invalid reply.
 */
export const parseSelection = (text: string, count: number, names: readonly string[], multi: boolean): Selection | null => {
  const value = asciiText(text.trim());
  if (!value || value.length > SELECTION_TEXT_LIMIT) return null;
  if (doneWords.has(value.toLowerCase())) return { kind: 'done' };
  const picked = new Set<number>();
  if (/^(?:全部|all)$/i.test(value)) {
    if (!multi) return null;
    for (let index = 0; index < count; index += 1) picked.add(index);
  } else {
    const tokens = value.split(/[\s,、]+/).filter(Boolean);
    const wholeName = tokens.every((token) => rangeToken.test(token)) ? -1 : findName(value, names);
    if (wholeName >= 0) picked.add(wholeName);
    else for (const token of tokens) {
      if (rangeToken.test(token)) {
        const [first, last = first] = token.split(rangeSplit).map(Number) as [number, number?];
        if (first! < 1 || last! < first! || last! > count) return null;
        for (let number = first!; number <= last!; number += 1) picked.add(number - 1);
        continue;
      }
      const index = findName(token, names);
      if (index < 0) return null;
      picked.add(index);
    }
  }
  if (!picked.size || (!multi && picked.size !== 1)) return null;
  return { kind: 'items', indexes: [...picked].sort((a, b) => a - b) };
};
const cleanName = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, NAME_LIMIT);

/** The member mids of each group, keyed by `memberKey`. A group that is not in the map has no known members. */
type GroupMembers = ReadonlyMap<string, ReadonlySet<string>>;
const memberKey = (group: Pick<GroupRef, 'chatType' | 'chatId'>) => `${group.chatType}\0${group.chatId}`;
/** The whitelisted persons of one group, as the Settings account selector shows them for that group: members of the group only. */
const peopleOfGroup = (state: PermissionState, group: Pick<GroupRef, 'chatType' | 'chatId'>, members: GroupMembers): PersonRef[] => {
  const mids = members.get(memberKey(group));
  if (!mids) return [];
  return state.subjects
    .filter((user) => mids.has(user.mid)
      && (user.grantScope === 'ACCOUNT' || user.chatScopes.some((scope) => scope.chatType === group.chatType && scope.chatId === group.chatId)))
    .map((user) => ({ mid: user.mid, name: cleanName(user.displayName || user.mid) || user.mid }));
};
/** The groups of the Settings group selector that have at least one eligible whitelisted person. */
const groupsOf = (state: PermissionState, members: GroupMembers): GroupRef[] => {
  const groups: GroupRef[] = [];
  for (const chat of state.eligibleChats) {
    if (chat.chatType !== 'group' && chat.chatType !== 'room') continue;
    const group = { chatType: chat.chatType, chatId: chat.chatId, title: cleanName(chat.title || chat.chatId) || chat.chatId };
    if (peopleOfGroup(state, group, members).length) groups.push(group);
  }
  return groups;
};
/** The same list as the Settings personal view: whitelisted persons whose grant covers the whole account. */
const personalOf = (state: PermissionState): PersonRef[] => state.subjects.filter((user) => user.grantScope === 'ACCOUNT')
  .map((user) => ({ mid: user.mid, name: cleanName(user.displayName || user.mid) || user.mid }));

/**
 * Effective value of every capability for one subject, in catalog order. Same order of precedence as
 * resolveUserPermissions and the Settings page: this chat's rule, the person's account-wide rule, the everyone rule,
 * the global default, then the catalog default. `version` is the version of this chat's own rule (0 when none).
 */
const capabilityStates = (state: PermissionState, subject: CapSubject) => dialogueCapabilities.map((entry) => {
  const scoped = state.rules.find((rule) => rule.permission === entry.id && rule.subject.kind === 'USER' && rule.subject.mid === subject.mid
    && rule.chatType === subject.chatType && rule.chatId === subject.chatId);
  const user = state.rules.find((rule) => rule.permission === entry.id && rule.subject.kind === 'USER' && rule.subject.mid === subject.mid && rule.chatType === null);
  const everyone = state.rules.find((rule) => rule.permission === entry.id && rule.subject.kind === 'EVERYONE' && rule.chatType === null);
  const effect = scoped?.effect ?? user?.effect ?? everyone?.effect ?? state.defaults.find((item) => item.permission === entry.id)?.effect ?? entry.defaultEffect;
  return { id: entry.id as DialogueCapability, allowed: effect === 'ALLOW', version: scoped?.version ?? 0 };
});

/** True when the message belongs to the permission dialogue and must not reach an Agent. */
export const claimed = (ticket: PermissionTicket | null): boolean => ticket?.kind === 'list' || ticket?.kind === 'reply'
  || ticket?.kind === 'invalid' || ticket?.kind === 'expired';

/**
 * In-memory `/權限` dialogue for the primary administrator's direct chat.
 * classify() is pure and only reads committed state while a batch is routed. enqueue() is called for admitted
 * messages only, in order; a bounded per-chat runner then owns every pending transition, so duplicates and
 * failed ingestion never move the dialogue.
 *
 * A runner keeps its queue slot until every underlying repository or transport promise has really settled, so
 * the 4-per-chat and 64-overall caps count in-flight operations. The bounds come from the layers below: the
 * repository runs each policy read/write under a PostgreSQL statement_timeout (commit or rollback, never
 * both), and the gateway send has its own response timeout and is cancelled through this service's signal.
 */
export class PermissionCommandService {
  private readonly pending = new Map<string, Pending>();
  private readonly queues = new Map<string, Queued[]>();
  private readonly runners = new Map<string, Promise<void>>();
  private readonly abort = new AbortController();
  private readonly now: () => number;
  private readonly onPolicyChanged: (() => void) | undefined;
  private readonly onPermissionsChanged: (() => void) | undefined;
  private readonly locale: Locale | string;
  private readonly onDiagnostic: PermissionCommandOptions['onDiagnostic'];
  private readonly groupMembers: PermissionCommandOptions['groupMembers'];
  private readonly acpBots: PermissionCommandOptions['acpBots'];
  private readonly communityChats: PermissionCommandOptions['communityChats'];
  private queued = 0;
  private nextId = 1;

  constructor(private readonly repository: Pick<AgentPermissionRepository, 'getExecutionPolicy' | 'setExecutionPolicy' | 'getState' | 'setPermission' | 'setGroupAdmin'>
      & Partial<Pick<AgentPermissionRepository, 'getCommunityRules'>>,
    private readonly transport: PermissionCommandTransport, options: PermissionCommandOptions = {}) {
    this.now = options.now ?? Date.now;
    this.onPolicyChanged = options.onPolicyChanged;
    this.onPermissionsChanged = options.onPermissionsChanged;
    this.locale = options.locale ?? 'en';
    this.onDiagnostic = options.onDiagnostic;
    this.groupMembers = options.groupMembers;
    this.acpBots = options.acpBots;
    this.communityChats = options.communityChats;
  }

  /** The community chats of the account for the target list. None when the option is missing; a failed read is reported and gives none. */
  private async communitiesOf(accountId: string): Promise<Array<{ ref: GroupRef; people: PersonRef[] }>> {
    const lookup = this.communityChats;
    if (!lookup || this.closed) return [];
    try {
      return (await lookup(accountId)).map((chat) => ({
        ref: { chatType: 'community', chatId: chat.chatId, title: cleanName(chat.title || chat.chatId) || chat.chatId },
        people: chat.members.map((member) => ({ mid: member.memberMid, name: cleanName(member.name || member.memberMid) || member.memberMid })),
      }));
    } catch (error) { if (!this.closed) this.report(error); return []; }
  }

  /** The state with the capability rules of one community chat added. The shared state view holds Talk rules only. */
  private async withCommunityRules(state: PermissionState, chatId: string): Promise<PermissionState> {
    const rules = await this.repository.getCommunityRules?.(chatId) ?? [];
    return { ...state, rules: [...state.rules, ...rules.map((rule) => ({ subject: { kind: 'USER' as const, mid: rule.mid },
      chatType: 'community' as unknown as 'group', chatId, permission: rule.permission, effect: rule.effect, version: rule.version }))] };
  }

  /** The approved ACP bots; none when the service is missing. A read failure throws, so each caller decides how to report it. */
  private async approvedBots(): Promise<Awaited<ReturnType<PermissionAcpBots['listApprovedBots']>>> {
    const service = this.acpBots?.();
    if (!service || this.closed) return [];
    return service.listApprovedBots();
  }

  /** Reports a failure through onDiagnostic. The reply behavior stays authoritative, so a listener failure is ignored. */
  private report(error: unknown): void {
    try { this.onDiagnostic?.(diagnosticFailure('database', 'persist', error)); } catch { /* Reply behavior remains authoritative. */ }
  }

  /** Loads the member set of each group or room of the state (or only of `only`). A missing option or a failed lookup gives an empty set. */
  private async loadMembers(accountId: string, state: PermissionState, only?: Pick<GroupRef, 'chatType' | 'chatId'>): Promise<GroupMembers> {
    const result = new Map<string, ReadonlySet<string>>();
    const lookup = this.groupMembers;
    if (!lookup) return result;
    const chats = state.eligibleChats.flatMap((chat) => (chat.chatType === 'group' || chat.chatType === 'room')
      && (!only || (chat.chatType === only.chatType && chat.chatId === only.chatId))
      ? [{ chatType: chat.chatType, chatId: chat.chatId }] : []);
    await Promise.all(chats.map(async (chat) => {
      if (this.closed) return;
      try { result.set(memberKey(chat), await lookup({ accountId, ...chat })); } catch { /* No members: the group stays out of the list. */ }
    }));
    return result;
  }

  private label(level: AgentExecutionLevel): string { return linePrompt(this.locale, promptKeys[level]); }

  private get closed(): boolean { return this.abort.signal.aborted; }

  /** Test-visible retained work. `queued` includes the ticket each runner is processing. */
  sizes(): { queued: number; runners: number; pending: number } {
    return { queued: this.queued, runners: this.runners.size, pending: this.pending.size };
  }

  classify(envelope: Envelope, isPrimaryAdmin: boolean): PermissionTicket | null {
    if (this.closed || !isPrimaryAdmin || envelope.chatType !== 'direct' || envelope.ingestion.source !== 'live'
      || envelope.kind !== 'text' || envelope.text === null) return null;
    const text = envelope.text.trim();
    if (isCommand(text)) return { kind: 'list' };
    const pending = this.pending.get(keyOf(envelope));
    if (!pending || !pending.armed) return null;
    const numbered = pending.stage !== 'confirm' && pending.stage !== 'capConfirm' && pending.stage !== 'botConfirm';
    if (pending.expiresAt <= this.now()) {
      // A numbers-only reply soon after expiry gets the expiry notice instead of reaching the Agent.
      return numbered && this.now() - pending.expiresAt <= EXPIRED_NOTICE_MS && !text.startsWith('/') && envelope.mentionIds.length === 0
        && isNumbersOnly(text) ? { kind: 'expired', pendingId: pending.id } : null;
    }
    // Confirmation replies are always claimed: any other text cancels the dialogue with a reply.
    if (!numbered) return { kind: 'reply', pendingId: pending.id };
    // A slash command or a message that mentions the Agent is not an answer: the dialogue ends and the message is routed as before.
    if (text.startsWith('/') || envelope.mentionIds.length > 0) return { kind: 'clear', pendingId: pending.id };
    return this.parse(pending, text) ? { kind: 'reply', pendingId: pending.id } : { kind: 'invalid', pendingId: pending.id };
  }

  /** The parsed reply of a numbered stage, or null when it is invalid there. */
  private parse(pending: ChoosePending | TargetPending | PersonPending | CapsPending | BotPending | ConfirmPending | CapConfirmPending | BotConfirmPending, text: string): Selection | null {
    if (pending.stage === 'choose') return parseSelection(text, levels.length, [], false);
    if (pending.stage === 'bot') return parseSelection(text, pending.items.length, [], true);
    if (pending.stage === 'target') return parseSelection(text, pending.targets.length + 1, ['', ...pending.targets.map((entry) => entry.kind === 'group' ? entry.title : entry.name)], false);
    if (pending.stage === 'person') return parseSelection(text, pending.people.length, pending.people.map((person) => person.name), true);
    if (pending.stage === 'caps') return parseSelection(text, pending.values.length, [], true);
    return null;
  }

  /** The highest number of the stage's list, for the invalid reply. */
  private optionCount(pending: Pending): number {
    return pending.stage === 'choose' ? levels.length : pending.stage === 'target' ? pending.targets.length + 1
      : pending.stage === 'person' ? pending.people.length : pending.stage === 'caps' ? pending.values.length
      : pending.stage === 'bot' ? pending.items.length : 1;
  }

  /**
   * Queues the dialogue effect of an admitted message. Synchronous; never sends or waits.
   * Beyond 4 tickets per chat or 64 overall (in-flight included) the new ticket is dropped without a reply or write.
   */
  enqueue(envelope: Envelope, ticket: PermissionTicket): void {
    if (this.closed) return;
    const key = keyOf(envelope);
    const queue = this.queues.get(key) ?? [];
    if (queue.length >= CHAT_QUEUE_LIMIT || this.queued >= GLOBAL_QUEUE_LIMIT) return;
    queue.push({ envelope, ticket });
    this.queued += 1;
    this.queues.set(key, queue);
    if (!this.runners.has(key)) this.runners.set(key, this.drain(key, queue));
  }

  /**
   * Stops admission, drops tickets that have not started, aborts in-flight sends and waits for in-flight
   * operations to settle. No reply is sent once close() began; a write already in flight may still commit.
   * After the returned promise resolves no repository or transport call happens again.
   */
  async close(): Promise<void> {
    this.abort.abort();
    this.pending.clear();
    for (const queue of this.queues.values()) this.queued -= queue.splice(1).length;
    await Promise.allSettled([...this.runners.values()]);
  }

  private async drain(key: string, queue: Queued[]): Promise<void> {
    await Promise.resolve(); // Let enqueue() register this runner before it can finish.
    try {
      while (!this.closed && queue.length) {
        const { envelope, ticket } = queue[0]!;
        try { await this.run(key, envelope, ticket); } catch { /* run() answers its own failures. */ }
        queue.shift();
        this.queued -= 1;
      }
    } finally {
      // Tickets left behind by close() never started. The empty check above and this removal run in one turn,
      // so a concurrent enqueue() starts a new runner instead of joining a finished one.
      this.queued -= queue.length;
      queue.length = 0;
      if (this.queues.get(key) === queue) this.queues.delete(key);
      this.runners.delete(key);
    }
  }

  private create<T extends Pending>(key: string, entry: Omit<T, 'id' | 'armed' | 'expiresAt' | 'invalid'>): T {
    const pending = { ...entry, id: this.nextId++, armed: false, expiresAt: this.now() + PENDING_TTL_MS, invalid: 0 } as T;
    this.pending.delete(key);
    this.pending.set(key, pending);
    if (this.pending.size > PENDING_LIMIT) {
      const now = this.now();
      for (const [other, entry] of this.pending) if (other !== key && entry.expiresAt <= now) this.pending.delete(other);
    }
    while (this.pending.size > PENDING_LIMIT) this.pending.delete(this.pending.keys().next().value!);
    return pending;
  }

  private current(key: string, pending: Pending): boolean {
    return !this.closed && this.pending.get(key) === pending;
  }

  /**
   * Sends one reply through the shared transport, validated like RoomAutomationService.sendOnce.
   * Returns true only for a confirmed `sent` result of this request on the current binding; anything else,
   * including failed, unknown, cancelled, a throw, a binding mismatch or close, counts as not sent.
   */
  private async reply(envelope: Envelope, text: string): Promise<boolean> {
    if (this.closed) return false;
    try {
      const binding = await this.transport.activeBinding(envelope.accountId);
      if (this.closed || !binding || binding.accountId !== envelope.accountId) return false;
      if (!await this.transport.isCurrentControl(binding) || this.closed) return false;
      const requestId = randomUUID();
      const command: SendTextCommand = { type: 'sendText', ...binding, accountId: envelope.accountId, chatType: 'direct',
        chatId: envelope.chatId, requestId, text: systemPrefixed(this.locale, text), replyToMessageId: envelope.messageId };
      const result = await this.transport.send(command, this.abort.signal);
      return !this.closed && result.type === 'sendResult' && result.requestId === requestId && result.accountId === binding.accountId
        && result.workerInstanceId === binding.workerInstanceId && result.controlEpoch === binding.controlEpoch
        && result.status === 'sent' && !!result.messageId;
    } catch { return false; }
  }

  /** Sends a prompt for a new pending entry and arms it only after the user can have seen it. */
  private async prompt(key: string, pending: Pending, envelope: Envelope, text: string): Promise<void> {
    if (!await this.reply(envelope, text) || !this.current(key, pending)) return;
    pending.armed = true;
    pending.expiresAt = this.now() + PENDING_TTL_MS;
  }

  private async read() {
    if (this.closed) throw new Error('Permission command service closed.');
    return this.repository.getExecutionPolicy();
  }

  private async run(key: string, envelope: Envelope, ticket: PermissionTicket): Promise<void> {
    if (this.closed) return;
    if (ticket.kind === 'clear') {
      if (this.pending.get(key)?.id === ticket.pendingId) this.pending.delete(key);
      return;
    }
    if (ticket.kind === 'expired') {
      if (this.pending.get(key)?.id !== ticket.pendingId) return;
      this.pending.delete(key);
      await this.reply(envelope, linePrompt(this.locale, 'permissionExpiredReply'));
      return;
    }
    if (ticket.kind === 'invalid') {
      const pending = this.pending.get(key);
      if (!pending || pending.id !== ticket.pendingId) { await this.reply(envelope, linePrompt(this.locale, 'permissionStale')); return; }
      pending.invalid += 1;
      if (pending.invalid >= INVALID_LIMIT) {
        this.pending.delete(key);
        await this.reply(envelope, linePrompt(this.locale, 'permissionInvalidEnd'));
        return;
      }
      pending.expiresAt = this.now() + PENDING_TTL_MS;
      const echo = (envelope.text ?? '').replace(/\s+/g, ' ').trim().slice(0, INVALID_ECHO_LIMIT);
      await this.reply(envelope, linePrompt(this.locale, pending.stage === 'person' || pending.stage === 'caps' || pending.stage === 'bot' ? 'permissionInvalidReply' : 'permissionInvalidReplyOne',
        { name: echo, text: String(this.optionCount(pending)) }));
      return;
    }
    try {
      if (ticket.kind === 'list') {
        const pending = this.create<TargetPending>(key, { stage: 'target', targets: [] });
        let state;
        try { state = await this.readState(envelope.accountId); } catch (error) {
          if (this.pending.get(key) === pending) this.pending.delete(key);
          throw error;
        }
        if (!this.current(key, pending)) return;
        const members = await this.loadMembers(envelope.accountId, state);
        if (!this.current(key, pending)) return;
        const communities = await this.communitiesOf(envelope.accountId);
        if (!this.current(key, pending)) return;
        const groups = [...groupsOf(state, members), ...communities.map((community) => community.ref)].map((group): TargetEntry => ({ kind: 'group', ...group }));
        const persons = personalOf(state).map((person): TargetEntry => ({ kind: 'person', ...person }));
        // A failed bot read leaves the bots out of the list; the groups and persons still work.
        let bots: Awaited<ReturnType<PermissionCommandService['approvedBots']>> = [];
        try { bots = await this.approvedBots(); } catch (error) { if (!this.closed) this.report(error); }
        if (!this.current(key, pending)) return;
        const botRows = bots.map((bot): TargetEntry => ({ kind: 'bot', botId: bot.botId, name: cleanName(bot.name) || bot.name }));
        const rows = [...groups, ...persons, ...botRows];
        const list = this.numberedList(linePrompt(this.locale, 'permissionTargetHeader'), [`1. ${linePrompt(this.locale, 'permissionTargetLevel')}`],
          rows.map((row) => row.kind === 'group' ? `${linePrompt(this.locale, row.chatType === 'community' ? 'permissionTargetCommunity' : 'permissionTargetGroup')} ${row.title}`
            : row.kind === 'bot' ? `${linePrompt(this.locale, 'permissionTargetBot')} ${row.name}`
            : `${linePrompt(this.locale, 'permissionTargetPerson')} ${row.name}`), 2);
        pending.targets = rows.slice(0, list.shown);
        await this.prompt(key, pending, envelope, list.text);
        return;
      }
      const pending = this.pending.get(key);
      if (!pending || pending.id !== ticket.pendingId) { await this.reply(envelope, linePrompt(this.locale, 'permissionStale')); return; }
      this.pending.delete(key);
      const text = (envelope.text ?? '').trim();
      if (pending.stage === 'target') { await this.pickTarget(key, envelope, pending, text); return; }
      if (pending.stage === 'person') { await this.pickPerson(key, envelope, pending, text); return; }
      if (pending.stage === 'caps') { await this.pickCapabilities(key, envelope, pending, text); return; }
      if (pending.stage === 'bot') { await this.pickBotItems(key, envelope, pending, text); return; }
      if (pending.stage === 'botConfirm') {
        if (!isConfirmation(text)) { await this.reply(envelope, linePrompt(this.locale, 'permissionCancelled')); return; }
        await this.applyBot(key, envelope, pending.bot, pending.items, pending.hiddenScopes, pending.toggled, pending.changed);
        return;
      }
      if (pending.stage === 'capConfirm') {
        if (!isConfirmation(text)) { await this.reply(envelope, linePrompt(this.locale, 'permissionCancelled')); return; }
        await this.applyToggles(key, envelope, pending.subjects, pending.toggles, pending.changed);
        return;
      }
      if (pending.stage === 'confirm') {
        if (!isConfirmation(text)) { await this.reply(envelope, linePrompt(this.locale, 'permissionCancelled')); return; }
        const policy = await this.read();
        await this.write(pending.level, policy.approvalTimeoutSeconds, policy.timeoutAction, pending.policyVersion);
        await this.reply(envelope, linePrompt(this.locale, 'permissionLoosened', { level: this.label(pending.level) }));
        return;
      }
      const selection = this.parse(pending, text);
      if (selection?.kind === 'done') { await this.reply(envelope, linePrompt(this.locale, 'permissionCancelled')); return; }
      const level = selection ? levels[selection.indexes[0]!] : undefined, policyVersion = pending.policyVersion;
      if (!level || policyVersion === null) { await this.reply(envelope, linePrompt(this.locale, 'permissionFailure')); return; }
      const policy = await this.read();
      if (level === policy.level) {
        await this.reply(envelope, linePrompt(this.locale, 'permissionAlready', { level: this.label(level) }));
      } else if (levels.indexOf(level) < levels.indexOf(policy.level)) {
        await this.write(level, policy.approvalTimeoutSeconds, policy.timeoutAction, policyVersion);
        await this.reply(envelope, linePrompt(this.locale, 'permissionChanged', { level: this.label(level) }));
      } else {
        if (this.closed) return;
        const confirm = this.create<ConfirmPending>(key, { stage: 'confirm', level, policyVersion });
        await this.prompt(key, confirm, envelope, linePrompt(this.locale, 'permissionLoosenConfirm', { level: this.label(level) }));
      }
    } catch (error) {
      if (this.closed) return;
      try { this.onDiagnostic?.(diagnosticFailure('database', 'persist', error)); } catch { /* Reply behavior remains authoritative. */ }
      await this.reply(envelope, linePrompt(this.locale, error instanceof AgentPermissionError && error.code === 'PERMISSION_VERSION_CONFLICT'
        ? 'permissionConflict' : 'permissionFailure'));
    }
  }

  private async readState(accountId: string): Promise<PermissionState> {
    if (this.closed) throw new Error('Permission command service closed.');
    return this.repository.getState(accountId);
  }

  /**
   * One message with a header, fixed leading lines and numbered rows. Rows that would pass the safe text length
   * are left out with a note; `shown` is how many rows were really listed, so only listed numbers can be chosen.
   */
  private numberedList(header: string, leading: string[], rows: string[], firstNumber: number): { text: string; shown: number } {
    const lines = [...leading];
    let length = header.length + leading.reduce((sum, line) => sum + line.length + 1, 0) + 1;
    let shown = 0;
    for (const row of rows) {
      const line = `${firstNumber + shown}. ${row}`;
      if (length + line.length + 1 > LIST_TEXT_LIMIT - NOTE_RESERVE) break;
      lines.push(line);
      length += line.length + 1;
      shown += 1;
    }
    const hidden = rows.length - shown;
    const note = hidden > 0 ? `\n${linePrompt(this.locale, 'permissionTargetTruncated', { name: String(hidden) })}` : '';
    return { text: `${header}\n${lines.join('\n')}${note}`, shown };
  }

  /** The Agent execution level dialogue (target item 1), unchanged. */
  private async startLevels(key: string, envelope: Envelope): Promise<void> {
    const pending = this.create<ChoosePending>(key, { stage: 'choose', policyVersion: null });
    let policy;
    try { policy = await this.read(); } catch (error) {
      if (this.pending.get(key) === pending) this.pending.delete(key);
      throw error;
    }
    if (!this.current(key, pending)) return;
    pending.policyVersion = policy.version;
    await this.prompt(key, pending, envelope, `${linePrompt(this.locale, 'permissionList', { level: this.label(policy.level) })}`
      + `${linePrompt(this.locale, 'permissionReplyInstruction')}\n${levels.map((level, index) =>
        `${index + 1}. ${this.label(level)}${level === policy.level ? linePrompt(this.locale, 'permissionCurrentMarker') : ''}`).join('\n')}`);
  }

  private async pickTarget(key: string, envelope: Envelope, pending: TargetPending, text: string): Promise<void> {
    const selection = this.parse(pending, text);
    if (selection?.kind === 'done') { await this.reply(envelope, linePrompt(this.locale, 'permissionCancelled')); return; }
    const index = selection ? selection.indexes[0]! : -1;
    if (index === 0) { await this.startLevels(key, envelope); return; }
    const entry = pending.targets[index - 1];
    if (!entry) { await this.reply(envelope, linePrompt(this.locale, 'permissionStale')); return; }
    if (entry.kind === 'bot') {
      const bot = (await this.approvedBots()).find((item) => item.botId === entry.botId);
      if (!bot) { await this.reply(envelope, linePrompt(this.locale, 'permissionStale')); return; }
      await this.showBot(key, envelope, bot, 0, '');
      return;
    }
    const state = await this.readState(envelope.accountId);
    if (entry.kind === 'group') {
      let group: GroupRef | undefined, people: PersonRef[];
      if (entry.chatType === 'community') {
        const community = (await this.communitiesOf(envelope.accountId)).find((item) => item.ref.chatId === entry.chatId);
        group = community?.ref; people = community?.people ?? [];
      } else {
        const members = await this.loadMembers(envelope.accountId, state, entry);
        group = groupsOf(state, members).find((item) => item.chatType === entry.chatType && item.chatId === entry.chatId);
        people = group ? peopleOfGroup(state, group, members) : [];
      }
      if (!group || !people.length) { await this.reply(envelope, linePrompt(this.locale, 'permissionStale')); return; }
      if (this.closed) return;
      const next = this.create<PersonPending>(key, { stage: 'person', group, people });
      const list = this.numberedList(linePrompt(this.locale, 'permissionPersonHeader', { name: group.title }), [], people.map((person) => person.name), 1);
      next.people = people.slice(0, list.shown);
      await this.prompt(key, next, envelope, list.text);
      return;
    }
    const person = personalOf(state).find((item) => item.mid === entry.mid);
    if (!person) { await this.reply(envelope, linePrompt(this.locale, 'permissionStale')); return; }
    await this.showCapabilities(key, envelope, state, [{ ...person, chatType: 'direct', chatId: person.mid,
      scope: linePrompt(this.locale, 'permissionCapScopeDirect') }], 0, '');
  }

  private async pickPerson(key: string, envelope: Envelope, pending: PersonPending, text: string): Promise<void> {
    const selection = this.parse(pending, text);
    if (selection?.kind === 'done') { await this.reply(envelope, linePrompt(this.locale, 'permissionCancelled')); return; }
    const chosen = selection ? selection.indexes.map((index) => pending.people[index]) : [];
    if (!chosen.length || chosen.some((person) => !person)) { await this.reply(envelope, linePrompt(this.locale, 'permissionStale')); return; }
    const state = await this.readState(envelope.accountId);
    let group: GroupRef | undefined, current: PersonRef[];
    if (pending.group.chatType === 'community') {
      const community = (await this.communitiesOf(envelope.accountId)).find((item) => item.ref.chatId === pending.group.chatId);
      group = community?.ref; current = community?.people ?? [];
    } else {
      const members = await this.loadMembers(envelope.accountId, state, pending.group);
      group = groupsOf(state, members).find((item) => item.chatType === pending.group.chatType && item.chatId === pending.group.chatId);
      current = group ? peopleOfGroup(state, group, members) : [];
    }
    const people = chosen.map((person) => current.find((item) => item.mid === person!.mid));
    if (!group || people.some((person) => !person)) { await this.reply(envelope, linePrompt(this.locale, 'permissionStale')); return; }
    await this.showCapabilities(key, envelope, state, people.map((person) => ({ ...person!, chatType: group.chatType, chatId: group.chatId, scope: group.title })), 0, '');
  }

  /** The names of the picked persons for the header; long lists end with the localized 「等 N 人」. */
  private subjectNames(subjects: CapSubject[]): string {
    const names = subjects.map((subject) => subject.name);
    const all = names.join(', ');
    if (all.length <= CAP_NAMES_LIMIT) return all;
    let shown = 0, length = 0;
    for (const name of names) {
      length += name.length + 2;
      if (shown > 0 && length > CAP_NAMES_LIMIT) break;
      shown += 1;
    }
    return `${names.slice(0, shown).join(', ')} ${linePrompt(this.locale, 'permissionCapMore', { name: String(names.length - shown) })}`;
  }

  /** Sends the capability list of one or more subjects of the same chat and waits for the next number reply. */
  private async showCapabilities(key: string, envelope: Envelope, state: PermissionState, subjects: CapSubject[], changed: number, prefix: string): Promise<void> {
    if (this.closed) return;
    const first = subjects[0]!;
    // A community chat has no group admin role: its Primary Admin member is marked in the App.
    const community = first.chatType === 'community';
    if (community) state = await this.withCommunityRules(state, first.chatId);
    const perSubject = subjects.map((subject) => {
      const items = capabilityStates(state, subject).map((item) => ({ allowed: item.allowed, version: item.version }));
      if (subject.chatType !== 'direct' && !community) {
        const admin = state.groupAdmins.find((item) => item.mid === subject.mid && item.chatType === subject.chatType && item.chatId === subject.chatId);
        items.push({ allowed: !!admin, version: admin?.version ?? 0 });
      }
      return items;
    });
    const labels = dialogueCapabilities.map((entry) => linePrompt(this.locale, capabilityKeys[entry.id as DialogueCapability]));
    if (first.chatType !== 'direct' && !community) labels.push(linePrompt(this.locale, 'permissionCapGroupAdmin'));
    const current = labels.map((_, index) => perSubject.map((items) => items[index]!.allowed));
    const values = current.map((row): boolean | null => row.every(Boolean) ? true : row.some(Boolean) ? null : false);
    const versions = labels.map((_, index) => perSubject.map((items) => items[index]!.version));
    const pending = this.create<CapsPending>(key, { stage: 'caps', subjects, values, versions, current, changed });
    const items = labels.map((label, index) => `${index + 1}. ${label} [${this.yesNo(values[index]!)}]`);
    await this.prompt(key, pending, envelope, `${prefix}${linePrompt(this.locale, 'permissionCapHeader', { name: this.subjectNames(subjects), scope: first.scope })}\n`
      + `${items.join('\n')}\n${linePrompt(this.locale, 'permissionCapReply')}\n${linePrompt(this.locale, 'permissionCapLocalOnly')}`);
  }

  private yesNo(value: boolean | null): string {
    return linePrompt(this.locale, value === null ? 'permissionCapMixed' : value ? 'permissionCapYes' : 'permissionCapNo');
  }

  private async pickCapabilities(key: string, envelope: Envelope, pending: CapsPending, text: string): Promise<void> {
    const selection = this.parse(pending, text);
    if (selection?.kind === 'done') { await this.reply(envelope, linePrompt(this.locale, 'permissionCapDone', { name: String(pending.changed) })); return; }
    if (!selection) { await this.reply(envelope, linePrompt(this.locale, 'permissionCancelled')); return; }
    const toggles = selection.indexes.map((index): Toggle => {
      // From yes to no; from no or mixed to yes. Only the persons whose value changes are written.
      const effect = pending.values[index] === true ? 'DENY' : 'ALLOW';
      const writes = pending.subjects.flatMap((subject, person) => pending.current[index]![person] === (effect === 'ALLOW') ? []
        : [{ subject, expectedVersion: pending.versions[index]![person]! }]);
      if (index >= dialogueCapabilities.length) {
        return { permission: GROUP_ADMIN_TOGGLE, effect, label: linePrompt(this.locale, 'permissionCapGroupAdmin'), writes };
      }
      const permission = dialogueCapabilities[index]!.id as DialogueCapability;
      return { permission, effect, label: linePrompt(this.locale, capabilityKeys[permission]), writes };
    });
    // Turning on the group admin role also needs a confirmation: it opens the management commands of the group.
    const risky = toggles.filter((toggle) => toggle.effect === 'ALLOW'
      && (toggle.permission === GROUP_ADMIN_TOGGLE || riskyCapabilities.has(toggle.permission)));
    if (!risky.length) { await this.applyToggles(key, envelope, pending.subjects, toggles, pending.changed); return; }
    // Turning on a risky item needs a confirmation; the whole selection is applied together or not at all.
    if (this.closed) return;
    const riskyLabels = risky.map((toggle) => toggle.label);
    const confirm = this.create<CapConfirmPending>(key, { stage: 'capConfirm', subjects: pending.subjects, toggles, riskyLabels, changed: pending.changed });
    await this.prompt(key, confirm, envelope, linePrompt(this.locale, 'permissionCapConfirm', { text: riskyLabels.join(' / ') }));
  }

  /** Writes each toggle through the same repository method as the Settings page, then sends the updated list. */
  private async applyToggles(key: string, envelope: Envelope, subjects: CapSubject[], toggles: Toggle[], changedBefore: number): Promise<void> {
    let written = 0;
    try {
      for (const toggle of toggles) for (const { subject, expectedVersion } of toggle.writes) {
        if (this.closed) throw new Error('Permission command service closed.');
        // Defense in depth: no reply can reach the Settings-only capability.
        if (toggle.permission === SETTINGS_ONLY_CAPABILITY) throw new AgentPermissionError('UNKNOWN_PERMISSION', 'This permission can be changed only in Settings.');
        if (toggle.permission === GROUP_ADMIN_TOGGLE) {
          if (subject.chatType === 'direct' || subject.chatType === 'community') throw new AgentPermissionError('INVALID_CHAT', 'A group admin belongs to a group or room.');
          await this.repository.setGroupAdmin({ accountId: envelope.accountId, mid: subject.mid, chatType: subject.chatType, chatId: subject.chatId,
            enabled: toggle.effect === 'ALLOW', expectedVersion }, 'line_primary_admin');
          written += 1;
          continue;
        }
        await this.repository.setPermission({ accountId: envelope.accountId, subject: { kind: 'USER', mid: subject.mid },
          chatType: subject.chatType, chatId: subject.chatId, permission: toggle.permission, effect: toggle.effect,
          expectedVersion }, 'line_primary_admin');
        written += 1;
      }
    } finally {
      if (written) try { this.onPermissionsChanged?.(); } catch { /* A listener failure does not undo the committed write. */ }
    }
    const summary = linePrompt(this.locale, 'permissionCapChanged',
      { text: toggles.map((toggle) => `${toggle.label} → ${this.yesNo(toggle.effect === 'ALLOW')}`).join(' / ') });
    let state;
    try { state = await this.readState(envelope.accountId); } catch (error) {
      // The writes are committed; report them even though the new list cannot be read.
      if (this.closed) return;
      try { this.onDiagnostic?.(diagnosticFailure('database', 'persist', error)); } catch { /* Reply behavior remains authoritative. */ }
      await this.reply(envelope, summary);
      return;
    }
    await this.showCapabilities(key, envelope, state, subjects, changedBefore + toggles.length, `${summary}\n\n`);
  }

  /**
   * Sends the list of one ACP bot: the MCP tools first, then the nine kinds of tool, numbered in one run. An item that is on carries the marker.
   * A tool that the bot has and the offered list lacks is listed too, so a save cannot drop it by accident; each name has one row.
   * The whole text stays inside the safe length. The nine kinds always fit; tool rows that do not fit are left out with a note, are not
   * numbered and are kept as they are by a write (`hiddenScopes`). A tool name shows with control characters replaced by a space.
   */
  private async showBot(key: string, envelope: Envelope, bot: { botId: string; name: string; mcpToolScopes: string[]; permissionAllow: AcpPermissionKind[] },
    changed: number, prefix: string): Promise<void> {
    if (this.closed) return;
    const marker = linePrompt(this.locale, 'permissionBotMarker');
    const toolIds = [...new Set([...ACP_BOT_OFFERED_TOOL_NAMES, ...bot.mcpToolScopes])];
    const toolItems = toolIds.map((id): BotItem => ({ group: 'tool', id, label: id.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' '), on: bot.mcpToolScopes.includes(id) }));
    const kindItems = ACP_PERMISSION_KINDS.map((id): BotItem => ({ group: 'kind', id, label: linePrompt(this.locale, 'permissionBotKind', { code: id }), on: bot.permissionAllow.includes(id) }));
    const head = `${prefix}${linePrompt(this.locale, 'permissionBotHeader', { name: bot.name })}\n${linePrompt(this.locale, 'permissionBotTools')}\n`;
    const kindsLabel = `${linePrompt(this.locale, 'permissionBotKinds')}\n`;
    const reply = linePrompt(this.locale, 'permissionBotReply');
    // The kind rows are measured with a three-digit number, which is never short.
    const kindsLength = kindItems.reduce((sum, item) => sum + `000. ${item.label}${marker}`.length + 1, 0);
    const budget = LIST_TEXT_LIMIT - NOTE_RESERVE - head.length - kindsLabel.length - reply.length - kindsLength;
    const toolLines: string[] = [];
    let used = 0;
    for (const [index, item] of toolItems.entries()) {
      const line = `${index + 1}. ${item.label}${item.on ? marker : ''}`;
      if (used + line.length + 1 > budget) break;
      toolLines.push(line);
      used += line.length + 1;
    }
    const shown = toolItems.slice(0, toolLines.length);
    const hidden = toolItems.length - shown.length;
    const shownIds = new Set(shown.map((item) => item.id));
    const hiddenScopes = [...new Set(bot.mcpToolScopes.filter((name) => !shownIds.has(name)))];
    const items = [...shown, ...kindItems];
    const note = hidden > 0 ? `${linePrompt(this.locale, 'permissionTargetTruncated', { name: String(hidden) })}\n` : '';
    const kindLines = kindItems.map((item, index) => `${shown.length + index + 1}. ${item.label}${item.on ? marker : ''}`);
    const pending = this.create<BotPending>(key, { stage: 'bot', bot: { botId: bot.botId, name: bot.name }, items, hiddenScopes, changed });
    await this.prompt(key, pending, envelope, `${head}${toolLines.map((line) => `${line}\n`).join('')}${note}${kindsLabel}${kindLines.join('\n')}\n${reply}`);
  }

  private async pickBotItems(key: string, envelope: Envelope, pending: BotPending, text: string): Promise<void> {
    const selection = this.parse(pending, text);
    if (selection?.kind === 'done') { await this.reply(envelope, linePrompt(this.locale, 'permissionCapDone', { name: String(pending.changed) })); return; }
    if (!selection) { await this.reply(envelope, linePrompt(this.locale, 'permissionCancelled')); return; }
    const toggled = selection.indexes;
    if (toggled.some((index) => !pending.items[index])) { await this.reply(envelope, linePrompt(this.locale, 'permissionStale')); return; }
    const turningOn = toggled.filter((index) => !pending.items[index]!.on);
    // Only turning items off applies at once. Turning one on asks first; the whole selection is applied together or not at all.
    if (!turningOn.length) { await this.applyBot(key, envelope, pending.bot, pending.items, pending.hiddenScopes, toggled, pending.changed); return; }
    if (this.closed) return;
    const confirm = this.create<BotConfirmPending>(key, { stage: 'botConfirm', bot: pending.bot, items: pending.items, hiddenScopes: pending.hiddenScopes, toggled, changed: pending.changed });
    const names = (indexes: number[]) => indexes.map((index) => pending.items[index]!.label).join(linePrompt(this.locale, 'permissionBotItemSep'));
    await this.prompt(key, confirm, envelope, linePrompt(this.locale, 'permissionBotConfirm',
      { text: names(turningOn), off: names(toggled.filter((index) => pending.items[index]!.on)) }));
  }

  /** Applies the toggles through AcpBotService (the settings save path), replies with the change and sends the new list. */
  private async applyBot(key: string, envelope: Envelope, ref: BotRef, items: BotItem[], hiddenScopes: string[], toggled: number[], changedBefore: number): Promise<void> {
    const service = this.acpBots?.();
    // A read failure throws to run(), which answers permissionFailure. Only a bot that is gone or not approved gives permissionStale.
    const fresh = (await this.approvedBots()).find((bot) => bot.botId === ref.botId);
    if (!service || !fresh) { await this.reply(envelope, linePrompt(this.locale, 'permissionStale')); return; }
    // The list that the user saw must still be the stored state; a change in Settings in between asks for a new dialogue.
    const isOn = (item: BotItem) => item.group === 'tool' ? fresh.mcpToolScopes.includes(item.id) : fresh.permissionAllow.includes(item.id as AcpPermissionKind);
    const shownIds = new Set(items.filter((item) => item.group === 'tool').map((item) => item.id));
    const freshHidden = new Set(fresh.mcpToolScopes.filter((name) => !shownIds.has(name)));
    if (items.some((item) => isOn(item) !== item.on) || freshHidden.size !== hiddenScopes.length || hiddenScopes.some((name) => !freshHidden.has(name))) {
      await this.reply(envelope, linePrompt(this.locale, 'permissionConflict'));
      return;
    }
    const next = items.map((item, index) => toggled.includes(index) ? !item.on : item.on);
    const mcpToolScopes = [...items.flatMap((item, index) => item.group === 'tool' && next[index] ? [item.id] : []), ...hiddenScopes];
    const permissionAllow = ACP_PERMISSION_KINDS.filter((kind) => items.some((item, index) => item.group === 'kind' && item.id === kind && next[index]));
    if (this.closed) throw new Error('Permission command service closed.');
    await service.changeAllowances(ref.botId, { mcpToolScopes, permissionAllow });
    const labels = (on: boolean) => toggled.filter((index) => next[index] === on).map((index) => items[index]!.label).join(linePrompt(this.locale, 'permissionBotItemSep'));
    const parts = [labels(true) ? linePrompt(this.locale, 'permissionBotOn', { text: labels(true) }) : '',
      labels(false) ? linePrompt(this.locale, 'permissionBotOff', { text: labels(false) }) : ''].filter(Boolean);
    const summary = linePrompt(this.locale, 'permissionBotUpdated', { name: ref.name, text: parts.join(linePrompt(this.locale, 'permissionBotPartSep')) });
    // The change is committed. When the new list cannot be read, the summary is still sent.
    let updated;
    try { updated = (await this.approvedBots()).find((bot) => bot.botId === ref.botId); } catch (error) { if (!this.closed) this.report(error); }
    if (!updated) { await this.reply(envelope, summary); return; }
    await this.showBot(key, envelope, updated, changedBefore + toggled.length, `${summary}\n\n`);
  }

  /** Awaits the repository until it commits or rolls back; a write that commits during close() stays committed. */
  private async write(level: AgentExecutionLevel, approvalTimeoutSeconds: number, timeoutAction: 'ALLOW' | 'DENY', expectedVersion: number): Promise<void> {
    if (this.closed) throw new Error('Permission command service closed.');
    await this.repository.setExecutionPolicy({ level, approvalTimeoutSeconds, timeoutAction, expectedVersion }, 'line_primary_admin');
    try { this.onPolicyChanged?.(); } catch { /* A listener failure does not undo the committed write. */ }
  }
}
