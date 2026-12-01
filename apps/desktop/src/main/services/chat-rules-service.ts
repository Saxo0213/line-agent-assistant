import type { ConversationKey } from '@line-agent/contracts';
import type { ChatFolderService } from './chat-folders.js';
import {
  AGENTS_MAX_BYTES, agentsTooLarge, commitRulesState, composeAgents, hasMarker, loadRulesState, restoreChatRules,
  snapshotChatRules, splitAgents, syncChatRules, type AgentsSplit, type RestoreCounts, type RulesFailure, type RulesSnapshot, type RulesState,
} from './chat-rules-files.js';
import { linePrompt, type LinePromptKey } from './line-prompts.js';
import type { RulesCommand } from './trigger-router.js';

const BASE_PREVIEW_CHARS = 500;
const MAX_LISTED_FILES = 30;

/** One change of the rules of a chat. `/rules` and the `set_chat_rules` tool both use it. */
export type ChatRulesChange =
  | { action: 'set'; text: string }
  | { action: 'clear' }
  | { action: 'add'; name: string; text: string }
  | { action: 'remove'; name: string };
/** `name` is the rule file that was added or removed. `missing` means that `remove` found no such rule file. */
export type ChatRulesApplied = { ok: true; name: string } | { ok: false; reason: RulesFailure | 'missing' };

export interface ChatRulesRestored extends RestoreCounts { jobId: string; accountId?: string }

export interface ChatRulesDependencies {
  folders: Pick<ChatFolderService, 'resolve'>;
  /** The Git executable found next to the Git Bash of the app, or undefined (then no Git boundary is made). */
  gitExecutable?: () => string | undefined;
  /** Called once per job whose protected files had to be restored. */
  onRestored?: (info: ChatRulesRestored) => void;
}

const FAILURE_TEXT: Record<RulesFailure, LinePromptKey> = {
  marker: 'rulesMarker', too_large: 'rulesTooLarge', unsafe: 'rulesUnsafe', io: 'rulesFailed',
};

/**
 * Per-chat Agent rules: the `/rules` command, the start-of-job sync of the rule files and the end-of-job protection of them.
 * One instance serves the LINE command path and the Agent job environment, so a /rules write and a job never undo each other.
 */
export class ChatRulesService {
  private readonly jobs = new Map<string, { directory: string; snapshot: RulesSnapshot; generation: number; accountId?: string }>();
  private readonly generations = new Map<string, number>();
  private readonly tails = new Map<string, Promise<unknown>>();

  constructor(private readonly dependencies: ChatRulesDependencies) {}

  private serialized<T>(directory: string, work: () => Promise<T>): Promise<T> {
    const run = (this.tails.get(directory) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.tails.set(directory, run.catch(() => undefined));
    return run;
  }

  /**
   * Start of a job in a chat folder: sync the files (CLAUDE.md, the marker block, the Git boundary) and, for a protected job,
   * keep the bytes of the rule files. A failed sync leaves the files as they are and never fails the job.
   */
  async begin(jobId: string, directory: string, options: { protect: boolean; accountId?: string }): Promise<void> {
    await this.serialized(directory, async () => {
      try { await syncChatRules(directory, this.dependencies.gitExecutable?.()); } catch { /* the job runs with the files as they are */ }
      if (!options.protect) return;
      try {
        this.jobs.set(jobId, { directory, snapshot: await snapshotChatRules(directory), generation: this.generations.get(directory) ?? 0,
          ...(options.accountId ? { accountId: options.accountId } : {}) });
      } catch { /* no snapshot: the Claude deny rules still apply */ }
    });
  }

  /** End of a job: undo every change a protected job made to AGENTS.md, CLAUDE.md or rules/**, then report it once. */
  async end(jobId: string): Promise<void> {
    const kept = this.jobs.get(jobId);
    if (!kept) return;
    this.jobs.delete(jobId);
    await this.serialized(kept.directory, async () => {
      // A /rules write during the job is the admin's change: it stays.
      if ((this.generations.get(kept.directory) ?? 0) !== kept.generation) return;
      const counts = await restoreChatRules(kept.directory, kept.snapshot);
      if (counts.changed + counts.added + counts.removed === 0) return;
      try { this.dependencies.onRestored?.({ jobId, ...(kept.accountId ? { accountId: kept.accountId } : {}), ...counts }); } catch { /* audit is best effort */ }
    });
  }

  /** The Primary Administrator's `/rules` in a group/room. Returns the reply text. */
  async execute(key: ConversationKey, command: RulesCommand, locale: string): Promise<string> {
    const text = (promptKey: LinePromptKey, params: { name?: string; text?: string } = {}) => linePrompt(locale, promptKey, params);
    if (command.action === 'usage') return text('rulesUsage');
    if (command.action === 'bad_name') return text('rulesBadName');
    const rules = command;
    const { path: directory } = await this.dependencies.folders.resolve(key.accountId, key.chatType, key.chatId, 'system:chat-rules');
    return this.serialized(directory, async () => {
      const loaded = await loadRulesState(directory);
      if (!loaded.ok) return text(FAILURE_TEXT[loaded.reason], { name: String(AGENTS_MAX_BYTES / 1024) });
      const { state } = loaded;
      const split = splitAgents(state.agents ?? '');
      if (rules.action === 'show') {
        const base = (split ? split.base : state.agents ?? '').trim();
        const listed = state.rules.slice(0, MAX_LISTED_FILES).map((rule) => text('rulesFileItem', { name: rule.name, text: String(rule.bytes) }));
        const more = state.rules.length - listed.length;
        return text('rulesStatus', {
          text: base ? Array.from(base).slice(0, BASE_PREVIEW_CHARS).join('') + (Array.from(base).length > BASE_PREVIEW_CHARS ? '…' : '') : text('rulesBaseEmpty'),
          name: listed.length ? [...listed, ...(more > 0 ? [`+${more}`] : [])].join('\n') : text('rulesNone') });
      }
      const change: ChatRulesChange | null = rules.action === 'set' ? { action: 'set', text: rules.text }
        : rules.action === 'add' ? { action: 'add', name: rules.name, text: rules.text }
          : rules.action === 'remove' ? { action: 'remove', name: rules.name }
            : rules.action === 'clear' ? { action: 'clear' } : null;
      if (!change) return text('rulesFailed');
      const applied = await this.applyLoaded(directory, state, split, change);
      if (!applied.ok) {
        if (applied.reason === 'missing') return text('rulesRemoveMissing', { name: change.action === 'remove' ? change.name : '' });
        return text(FAILURE_TEXT[applied.reason], { name: String(AGENTS_MAX_BYTES / 1024) });
      }
      switch (change.action) {
        case 'set': return text('rulesSet');
        case 'clear': return text('rulesCleared');
        case 'add': return text('rulesAdded', { name: change.name });
        default: return text('rulesRemoved', { name: applied.name });
      }
    });
  }

  /** The base text and the rule files of one chat, for the `get_chat_rules` tool. */
  async read(key: ConversationKey): Promise<{ ok: true; base: string; rules: Array<{ name: string; text: string }> } | { ok: false; reason: RulesFailure }> {
    const { path: directory } = await this.dependencies.folders.resolve(key.accountId, key.chatType, key.chatId, 'system:chat-rules');
    return this.serialized(directory, async () => {
      const loaded = await loadRulesState(directory);
      if (!loaded.ok) return loaded;
      const split = splitAgents(loaded.state.agents ?? '');
      return { ok: true as const, base: (split ? split.base : loaded.state.agents ?? '').trim(),
        rules: loaded.state.rules.map((rule) => ({ name: rule.name, text: rule.text.trim() })) };
    });
  }

  /** One change of the rules of one chat, for the `set_chat_rules` tool. It uses the same write path as `/rules`. */
  async change(key: ConversationKey, change: ChatRulesChange): Promise<ChatRulesApplied> {
    const { path: directory } = await this.dependencies.folders.resolve(key.accountId, key.chatType, key.chatId, 'system:chat-rules');
    return this.serialized(directory, async () => {
      const loaded = await loadRulesState(directory);
      if (!loaded.ok) return loaded;
      const split = splitAgents(loaded.state.agents ?? '');
      return this.applyLoaded(directory, loaded.state, split, change);
    });
  }

  /** The one write path. The caller holds the serialized slot of `directory`. */
  private async applyLoaded(
    directory: string, state: RulesState, split: AgentsSplit | null, change: ChatRulesChange,
  ): Promise<ChatRulesApplied> {
    if (!split) return { ok: false, reason: 'marker' };
    let rules = state.rules;
    let newBase: string | undefined;
    let rule: { name: string; text: string } | { name: string; remove: true } | undefined;
    let name = '';
    if (change.action === 'set') {
      if (hasMarker(change.text)) return { ok: false, reason: 'marker' };
      newBase = change.text;
    } else if (change.action === 'clear') {
      newBase = '';
    } else if (change.action === 'add') {
      if (hasMarker(change.text)) return { ok: false, reason: 'marker' };
      name = change.name;
      rule = { name: change.name, text: change.text };
      rules = [...rules.filter((item) => item.name.toLowerCase() !== change.name.toLowerCase()),
        { name: change.name, text: change.text, bytes: Buffer.byteLength(`${change.text.trim()}\n`, 'utf8') }]
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } else {
      const existing = rules.find((item) => item.name.toLowerCase() === change.name.toLowerCase());
      if (!existing) return { ok: false, reason: 'missing' };
      name = existing.name;
      rule = { name: existing.name, remove: true };
      rules = rules.filter((item) => item !== existing);
    }
    const content = composeAgents(state.agents, split, newBase, rules);
    if (agentsTooLarge(content)) return { ok: false, reason: 'too_large' };
    const ok = await commitRulesState(directory, { agents: content, original: state.agents, ...(rule ? { rule } : {}) },
      rules.length > 0, this.dependencies.gitExecutable?.());
    // A running protected job must not undo this write.
    this.generations.set(directory, (this.generations.get(directory) ?? 0) + 1);
    return ok ? { ok: true, name } : { ok: false, reason: 'io' };
  }
}
