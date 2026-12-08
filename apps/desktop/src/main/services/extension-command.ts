import { randomUUID } from 'node:crypto';
import { AgentExtensionsError } from '@line-agent/database';
import type { WritableConversationKey } from '@line-agent/contracts';
import { EXTENSION_COMMAND_PRINCIPAL, type SystemTextInput, type SystemTextResult } from './agent-line-send-service.js';
import { systemPrefixed } from './line-prompts.js';

/**
 * `/擴充` (docs/design/mcp-extension-chat-scope.md section 6): the Primary Administrator binds the MCP extensions to the chat
 * that the command is sent in. `usage` is a malformed command. The reply goes through the same system reply path as `/folder`.
 */
export type ExtensionCommand =
  | { type: 'extension'; action: 'list' | 'off' | 'usage' }
  | { type: 'extension'; action: 'toggle'; numbers: number[] };

export const EXTENSION_COMMAND_TEXT = {
  usage: '用法：/擴充（列出）、/擴充 <編號> [<編號>…]（切換載入）、/擴充 off（全部解除）',
  none: '尚未啟用任何擴充',
  failed: '擴充設定失敗，請稍後再試',
  limit: '此擴充已達可載入的聊天室數量上限',
  list: (rows: ReadonlyArray<{ name: string; loaded: boolean }>) =>
    ['本聊天室的擴充：', ...rows.map((row, index) => `${index + 1}. ${row.name} — ${row.loaded ? '已載入' : '未載入'}`),
      '用法：/擴充 <編號> [<編號>…]（切換載入）、/擴充 off（全部解除）'].join('\n'),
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
  if (!/^\d{1,9}(?:\s+\d{1,9})*$/.test(argument)) return { type: 'extension', action: 'usage' };
  return { type: 'extension', action: 'toggle', numbers: [...new Set(argument.split(/\s+/).map(Number))] };
}

/** The binding operations of the extension repository (through AgentExtensionsService). */
export interface ExtensionCommandStore {
  chatServers(key: { accountId: string; chatType: string; chatId: string }): Promise<Array<{ id: string; name: string; loaded: boolean }>>;
  toggleChat(key: { accountId: string; chatType: string; chatId: string }, serverId: string, actor: string): Promise<boolean>;
  clearChat(key: { accountId: string; chatType: string; chatId: string }, actor: string): Promise<string[]>;
}

export interface ExtensionCommandServiceOptions {
  store: ExtensionCommandStore;
  sendSystemText(input: SystemTextInput): Promise<SystemTextResult>;
  /** The app locale of the system prefix of the replies (default en). */
  locale?: string;
  onError?(error: unknown): void;
}

const laneKey = (key: WritableConversationKey): string => JSON.stringify([key.accountId, key.chatType, key.chatId]);
/** A server that a chat may load: its name has no `__` and does not end with `_` (the same rule as `resolveForRun`). */
const isChatEligible = (name: string): boolean => !name.includes('__') && !name.endsWith('_');

/** `/擴充` for the Primary Administrator. Commands of one chat run in order. */
export class ExtensionCommandService {
  private readonly lanes = new Map<string, Promise<unknown>>();

  constructor(private readonly options: ExtensionCommandServiceOptions) {}

  handleCommand(key: WritableConversationKey, actor: string, command: ExtensionCommand): Promise<void> {
    const id = laneKey(key);
    const run = (this.lanes.get(id) ?? Promise.resolve()).then(async () => {
      let reply: string;
      try { reply = await this.execute(key, actor, command); }
      catch (error) {
        this.options.onError?.(error);
        reply = error instanceof AgentExtensionsError && error.code === 'LIMIT' ? EXTENSION_COMMAND_TEXT.limit : EXTENSION_COMMAND_TEXT.failed;
      }
      await this.notify(key, reply);
    }).catch((error: unknown) => this.options.onError?.(error));
    this.lanes.set(id, run);
    void run.finally(() => { if (this.lanes.get(id) === run) this.lanes.delete(id); });
    return run;
  }

  private async list(key: WritableConversationKey): Promise<Array<{ id: string; name: string; loaded: boolean }>> {
    return (await this.options.store.chatServers(key)).filter((row) => isChatEligible(row.name));
  }

  private async execute(key: WritableConversationKey, actor: string, command: ExtensionCommand): Promise<string> {
    const store = this.options.store;
    if (command.action === 'usage') return EXTENSION_COMMAND_TEXT.usage;
    if (command.action === 'off') await store.clearChat(key, actor);
    let rows = await this.list(key);
    if (rows.length === 0) return EXTENSION_COMMAND_TEXT.none;
    if (command.action === 'toggle') {
      // Check every number first: one bad number changes nothing.
      if (command.numbers.some((number) => number < 1 || number > rows.length)) return EXTENSION_COMMAND_TEXT.usage;
      for (const number of command.numbers) await store.toggleChat(key, rows[number - 1]!.id, actor);
      rows = await this.list(key);
    }
    return EXTENSION_COMMAND_TEXT.list(rows);
  }

  private async notify(key: WritableConversationKey, text: string): Promise<void> {
    try {
      await this.options.sendSystemText({ runId: randomUUID(), principalId: EXTENSION_COMMAND_PRINCIPAL,
        target: { accountId: key.accountId, chatType: key.chatType, chatId: key.chatId }, text: systemPrefixed(this.options.locale ?? 'en', text) });
    } catch (error) { this.options.onError?.(error); }
  }
}
