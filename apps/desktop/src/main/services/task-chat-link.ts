import type { WritableConversationKey } from '@line-agent/contracts';
import type { AgentJobStatusProjection, AgentTask, AgentTaskNote, AgentTaskWake, TaskTriggerProbe } from '@line-agent/database';
import { agentTaskChatContext } from './agent-task-prompt.js';
import type { TurnMessage } from './direct-turn-gate.js';

/** The task that a message matches by the rules, with the trigger that names it. */
export interface TaskChatMatch { taskId: string; triggerId: string }

/** A stored message that an open task watches. */
export interface TaskChatSource { accountId: string; chatType: string; chatId: string; messageId: string }

/** What LineService needs from the task link. */
export interface TaskChatControl {
  /** The open tasks that the message matches by the rules. Empty when none. */
  match(probe: TaskTriggerProbe): Promise<TaskChatMatch[]>;
  /** The task block (data) that the chat job prompt gets. */
  context(matches: readonly TaskChatMatch[]): Promise<string>;
  /** The chat job of the message waits in the queue. The tasks wake after it ended. */
  expectJob(source: TaskChatSource, matches: readonly TaskChatMatch[]): void;
  /**
   * The tasks wake now for a message whose chat job ended (the same wake that `onJobStatus` runs for an expected job).
   * `chatAnswered` is true when the job completed. It holds no memory: the caller (the conversation Turn) finds the matches in the database.
   */
  wakeAfterJob(source: TaskChatSource, matches: readonly TaskChatMatch[], chatAnswered: boolean): Promise<void>;
  /** A message of a direct chat without a chat job waits for the end of the turn. */
  holdForTurn(source: TaskChatSource, matches: readonly TaskChatMatch[]): void;
  /** No chat job answers the message: the rules wake the tasks now (rules mode). */
  wakeByRules(source: TaskChatSource): void;
}

export interface TaskChatStore {
  matchOpenTaskTriggers(probe: TaskTriggerProbe): Promise<Array<{ taskId: string; triggerId: string }>>;
  getTask(taskId: string): Promise<AgentTask | null>;
  listNotes(taskId: string): Promise<AgentTaskNote[]>;
  matchStoredMessage(source: TaskChatSource, options?: { triggerNotAfterMessage?: boolean }): Promise<Array<{ taskId: string; triggerId: string }>>;
  addMessageWake(taskId: string, source: TaskChatSource, options: { triggerId?: string; judge: { by: 'rules' }; chatAnswered?: boolean }): Promise<AgentTaskWake | null>;
}

export interface TaskChatLinkOptions {
  store: TaskChatStore;
  /** True in Jev mode: the Jev judge wakes the tasks, so `wakeByRules` does nothing. */
  jevEnabled: () => Promise<boolean>;
  onError?: (error: unknown) => void;
}

interface Entry { sources: Array<{ source: TaskChatSource; matches: readonly TaskChatMatch[] }> }

const PENDING_MAX = 512;
const chatKeyText = (key: { accountId: string; chatType: string; chatId: string }): string => JSON.stringify([key.accountId, key.chatType, key.chatId]);
const messageKeyText = (source: TaskChatSource): string => JSON.stringify([source.accountId, source.chatType, source.chatId, source.messageId]);

/**
 * Link between the normal chat job and the open Agent tasks. A message of a person that a task watches is answered by the chat job
 * (the prompt carries the task block). After the job ended the task wakes with the message and a mark that the chat answered.
 * The state is in memory: a restart drops it.
 */
export class TaskChatLink implements TaskChatControl {
  /** Chat jobs in the queue, by the message that started the job. */
  private readonly jobs = new Map<string, Entry>();
  /** Messages that wait for the end of the turn, by chat. */
  private readonly turnItems = new Map<string, Array<{ source: TaskChatSource; matches: readonly TaskChatMatch[] }>>();

  constructor(private readonly options: TaskChatLinkOptions) {}

  async match(probe: TaskTriggerProbe): Promise<TaskChatMatch[]> {
    try { return await this.options.store.matchOpenTaskTriggers(probe); } catch (error) { this.report(error); return []; }
  }

  async context(matches: readonly TaskChatMatch[]): Promise<string> {
    const tasks: Array<Parameters<typeof agentTaskChatContext>[0][number]> = [];
    for (const taskId of new Set(matches.map((item) => item.taskId))) {
      try {
        const task = await this.options.store.getTask(taskId);
        if (!task || task.status === 'done' || task.status === 'canceled') continue;
        tasks.push({ task, notes: await this.options.store.listNotes(taskId) });
      } catch (error) { this.report(error); }
    }
    return tasks.length > 0 ? agentTaskChatContext(tasks) : '';
  }

  expectJob(source: TaskChatSource, matches: readonly TaskChatMatch[]): void {
    if (this.jobs.size >= PENDING_MAX) { const oldest = this.jobs.keys().next(); if (!oldest.done) this.jobs.delete(oldest.value); }
    this.jobs.set(messageKeyText(source), { sources: [{ source, matches }] });
  }

  wakeAfterJob(source: TaskChatSource, matches: readonly TaskChatMatch[], chatAnswered: boolean): Promise<void> {
    return this.wake(source, matches, chatAnswered);
  }

  holdForTurn(source: TaskChatSource, matches: readonly TaskChatMatch[]): void {
    const id = chatKeyText(source);
    const list = this.turnItems.get(id) ?? [];
    list.push({ source, matches });
    this.turnItems.set(id, list);
  }

  /**
   * The direct turn ended. The held messages without a chat job join the wake that follows the last chat job of the turn.
   * Without a chat job in the turn the tasks wake now, as they did before (no chat answered).
   */
  settleTurn(key: WritableConversationKey, messages: readonly TurnMessage[]): void {
    const held = this.turnItems.get(chatKeyText(key));
    this.turnItems.delete(chatKeyText(key));
    if (!held || held.length === 0) return;
    const lastJob = [...messages].reverse().find((message) => message.hasJob);
    const entry = lastJob ? this.jobs.get(messageKeyText({ ...key, messageId: lastJob.messageId })) : undefined;
    if (entry) { entry.sources.push(...held); return; }
    for (const item of held) void this.wake(item.source, item.matches, false);
  }

  /** A status change of a LINE job. A job that ended wakes the tasks of its message. Completed means that the chat answered. */
  onJobStatus(projection: Pick<AgentJobStatusProjection, 'sourceType' | 'sourceMessageId' | 'accountId' | 'chatType' | 'chatId' | 'status'>): void {
    if (projection.sourceType !== 'line' || !projection.sourceMessageId) return;
    if (projection.status === 'queued' || projection.status === 'running') return;
    if (projection.accountId === null || projection.chatType === null || projection.chatId === null) return;
    const id = messageKeyText({ accountId: projection.accountId, chatType: projection.chatType, chatId: projection.chatId, messageId: projection.sourceMessageId });
    const entry = this.jobs.get(id);
    if (!entry) return;
    this.jobs.delete(id);
    for (const item of entry.sources) void this.wake(item.source, item.matches, projection.status === 'completed');
  }

  wakeByRules(source: TaskChatSource): void {
    void (async () => {
      try {
        if (await this.options.jevEnabled()) return;
        for (const match of await this.options.store.matchStoredMessage(source)) {
          await this.options.store.addMessageWake(match.taskId, source, { triggerId: match.triggerId, judge: { by: 'rules' } });
        }
      } catch (error) { this.report(error); }
    })();
  }

  private async wake(source: TaskChatSource, matches: readonly TaskChatMatch[], chatAnswered: boolean): Promise<void> {
    for (const match of matches) {
      try { await this.options.store.addMessageWake(match.taskId, source, { triggerId: match.triggerId, judge: { by: 'rules' }, ...(chatAnswered ? { chatAnswered: true } : {}) }); }
      catch (error) { this.report(error); }
    }
  }

  private report(error: unknown): void {
    try { this.options.onError?.(error); } catch { /* A diagnostic never changes the link. */ }
  }
}
