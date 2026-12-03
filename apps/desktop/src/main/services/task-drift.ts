import type { AgentTaskDriftTarget, AgentTaskJudgmentDecision, AgentTaskJudgmentInput, AgentTaskRepository } from '@line-agent/database';
import type { JevJudgeResult } from './jev-task-judge.js';

/** The repository calls that the drift step uses. */
export type TaskDriftStore = Pick<AgentTaskRepository, 'driftTargets' | 'recordJudgments' | 'addDriftWake' | 'setDriftState'>;

export interface TaskDriftMessage { accountId: string; chatType: string; chatId: string; messageId: string; senderId: string }

/** The repository calls that the rules wake uses. */
export type TaskRulesWakeStore = Pick<AgentTaskRepository, 'matchStoredMessage' | 'addMessageWake'>;

/**
 * Jev mode: a stored message that matches a message trigger by the rules (the chat and the sender filter) wakes that task, also when Jev
 * chose another task or none. The task that Jev already woke is skipped, and addMessageWake never adds the same message to a task two times.
 * Returns the ids of the tasks that this call woke.
 */
export async function wakeRulesMatchedTasks(store: TaskRulesWakeStore, source: { accountId: string; chatType: string; chatId: string; messageId: string },
  judged: JevJudgeResult, startup: boolean): Promise<string[]> {
  const woken: string[] = [];
  for (const match of await store.matchStoredMessage(source, { triggerNotAfterMessage: startup })) {
    if (judged.kind === 'task' && match.taskId === judged.taskId) continue;
    if (await store.addMessageWake(match.taskId, source, { triggerId: match.triggerId, judge: { by: 'rules' }, triggerNotAfterMessage: startup })) woken.push(match.taskId);
  }
  return woken;
}

/**
 * Acts on the extra answers of the Jev judge for one stored message (Jev mode only). `wokenTaskId` is the task that the which_task answer
 * already woke with a message wake (or null). One judgment row is stored for each task whose message trigger names the chat and for which
 * the judge gave a relation answer.
 *   reply          the which_task answer woke the task, or the relation answer is reply.
 *   related_info   the relation answer is info: the next run of the task shows the message.
 *   forgot         the waited person moved on. Drift state none: a good moment adds a drift wake (forgot_woken), a bad moment sets pending
 *                  (forgot_pending). A missing moment answer does nothing. State pending or woken adds no new wake.
 *   pending state  any other message in the chat, from any sender, with a good moment adds the drift wake (forgot_woken).
 * A reply or info message never adds a drift wake: the person works on the task.
 */
export async function applyJevExtras(store: TaskDriftStore, message: TaskDriftMessage, judged: JevJudgeResult, wokenTaskId: string | null, alsoWokenTaskIds: readonly string[] = []): Promise<void> {
  if (judged.kind === 'unavailable' || !judged.extras) return;
  const { relations, moment } = judged.extras;
  const targets = await store.driftTargets(message);
  if (targets.length === 0) return;
  const source = { accountId: message.accountId, chatType: message.chatType, chatId: message.chatId, messageId: message.messageId };
  const byTask = new Map<string, AgentTaskDriftTarget[]>();
  for (const target of targets) byTask.set(target.taskId, [...(byTask.get(target.taskId) ?? []), target]);
  const rows: AgentTaskJudgmentInput[] = [];
  for (const [taskId, triggers] of byTask) {
    const relation = relations.find((item) => item.taskId === taskId);
    const woke = wokenTaskId === taskId;
    const top = woke || alsoWokenTaskIds.includes(taskId) ? 'reply' : relation?.top;
    const judge = { reply: relation?.reply ?? 0, forgot: relation?.forgot ?? 0, momentGood: moment?.probability ?? null };
    let decision: AgentTaskJudgmentDecision | null = null;
    if (top === 'reply') decision = 'reply';
    else if (top === 'info') decision = 'related_info';
    else {
      const forgotTrigger = top === 'forgot' ? triggers.find((trigger) => trigger.senders === null || trigger.senders.includes(message.senderId)) : undefined;
      if (forgotTrigger) {
        if (forgotTrigger.driftState === 'woken') decision = 'forgot_woken';
        else if (moment?.good === true) {
          if (await store.addDriftWake(forgotTrigger.triggerId, source, ['none', 'pending'], judge)) decision = 'forgot_woken';
        } else if (forgotTrigger.driftState === 'pending') decision = 'forgot_pending';
        else if (moment?.good === false && await store.setDriftState(forgotTrigger.triggerId, 'none', 'pending')) decision = 'forgot_pending';
      }
      if (decision === null && moment?.good === true) {
        const pending = triggers.find((trigger) => trigger.driftState === 'pending');
        if (pending && await store.addDriftWake(pending.triggerId, source, ['pending'], judge)) decision = 'forgot_woken';
      }
      if (decision === null && relation && (top === 'unrelated' || (top === 'forgot' && !forgotTrigger))) decision = 'unrelated';
    }
    if (decision === null) continue;
    const replyProbability = woke && judged.kind === 'task' ? Math.max(judge.reply, judged.probability) : judge.reply;
    rows.push({ taskId, ...source, decision, replyProbability, forgotProbability: judge.forgot, momentGood: judge.momentGood });
  }
  await store.recordJudgments(rows);
}
