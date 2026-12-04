import { randomUUID } from 'node:crypto';
import type { ReplyItemStatus } from '@line-agent/contracts';
import type { ConversationReplyItemsRepository, ReplyItemRow } from '@line-agent/database';
import type { ReplyPlanServiceDeps } from './reply-plan-service.js';

/** An in-memory stand-in of ConversationReplyItemsRepository for tests of the reply plan service. `continues` maps a job to the job that it continues. */
export function fakeReplyItems(continues: Record<string, string> = {}): { repo: ReplyPlanServiceDeps['items']; rows: ReplyItemRow[] } {
  const rows: ReplyItemRow[] = [];
  const setStatus = (id: string, status: ReplyItemStatus, extra: Partial<ReplyItemRow> = {}): boolean => {
    const row = rows.find((candidate) => candidate.itemId === id && candidate.status === 'open');
    if (!row) return false;
    Object.assign(row, { status }, extra);
    return true;
  };
  const repo: ReplyPlanServiceDeps['items'] = {
    async scopeJobIds(jobId) { return continues[jobId] ? [jobId, continues[jobId]!] : [jobId]; },
    async isContinuation(jobId) { return jobId in continues; },
    async replacePlan(input) {
      for (let index = rows.length - 1; index >= 0; index--) if (rows[index]!.jobId === input.jobId && rows[index]!.status === 'open') rows.splice(index, 1);
      const next = Math.max(0, ...rows.filter((row) => row.jobId === input.jobId).map((row) => row.seq));
      input.texts.forEach((text, index) => rows.push({ itemId: randomUUID(), jobId: input.jobId, accountId: input.accountId, chatId: input.chatId, seq: next + index + 1, text,
        status: 'open', reason: null, sendTriedAt: null, answeredAt: null, dependsOn: (input.dependsOn?.[index] ?? []).map((position) => next + position), sourceMessageId: null }));
      return rows.filter((row) => row.jobId === input.jobId).sort((a, b) => a.seq - b.seq);
    },
    async appendItems(input) {
      const next = Math.max(0, ...rows.filter((row) => row.jobId === input.jobId).map((row) => row.seq));
      input.items.forEach((item, index) => rows.push({ itemId: randomUUID(), jobId: input.jobId, accountId: input.accountId, chatId: input.chatId, seq: next + index + 1, text: item.text,
        status: 'open', reason: null, sendTriedAt: null, answeredAt: null, dependsOn: [...(item.dependsOn ?? [])], sourceMessageId: item.sourceMessageId ?? null }));
      return rows.filter((row) => row.jobId === input.jobId).sort((a, b) => a.seq - b.seq);
    },
    async get(id) { return rows.find((row) => row.itemId === id) ?? null; },
    async list(jobIds) { return jobIds.flatMap((jobId) => rows.filter((row) => row.jobId === jobId).sort((a, b) => a.seq - b.seq)); },
    async markSendTried(id) { const row = rows.find((candidate) => candidate.itemId === id && candidate.status === 'open'); if (row) row.sendTriedAt = new Date(); return !!row; },
    async markDropped(id) { return setStatus(id, 'dropped', { sendTriedAt: null }); },
    async markAnswered(id) { return setStatus(id, 'answered', { answeredAt: new Date() }); },
    async markSkipped(id, reason) { return setStatus(id, 'skipped', { reason }); },
    async markCarried(jobIds) { let n = 0; for (const row of rows) if (jobIds.includes(row.jobId) && row.status === 'open') { row.status = 'carried'; n++; } return n; },
    async dropOpen(jobId) { let n = 0; for (const row of rows) if (row.jobId === jobId && row.status === 'open') { row.status = 'dropped'; n++; } return n; },
    async countSendTried(jobId) { return rows.filter((row) => row.jobId === jobId && row.sendTriedAt !== null).length; },
  } satisfies Pick<ConversationReplyItemsRepository, keyof ReplyPlanServiceDeps['items']>;
  return { repo, rows };
}
