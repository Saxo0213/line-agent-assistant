import { describe, expect, it, vi } from 'vitest';
import { createConversationWiring } from './conversation-wiring.js';

const row = (messageId: string, senderId: string, text: string) => ({ messageId, chatId: 'chat', senderId, kind: 'text', text, storedText: text,
  replyToMessageId: null, mentionIds: [], attachmentName: null });

function setup(options: { primary?: string } = {}) {
  const wakes: Array<{ messageId: string; taskIds: string[]; chatAnswered: boolean }> = [];
  const rows = [row('m1', 'friend', 'one'), row('m2', 'friend', 'two'), row('m3', 'admin', 'three')];
  const taskChat = {
    match: vi.fn(async (probe: { messageId?: string }) => probe.messageId === 'm2' ? [] : [{ taskId: `t-${probe.messageId}`, triggerId: 'tr' }]),
    context: vi.fn(async () => ''),
    wakeAfterJob: vi.fn(async (source: { messageId: string }, matches: ReadonlyArray<{ taskId: string }>, chatAnswered: boolean) => {
      wakes.push({ messageId: source.messageId, taskIds: matches.map((item) => item.taskId), chatAnswered });
    }),
  };
  const wiring = createConversationWiring({
    messages: { loadTurnMessageContents: async (_account: string, ids: readonly string[]) => rows.filter((item) => ids.includes(item.messageId)) },
    settings: { getConversationAgent: async () => ({ enabled: true, provider: null }), getAppSetting: async () => undefined },
    admins: { isPrimaryAdministrator: async (_account: string, _chat: string, sender: string) => sender === (options.primary ?? 'admin') },
    friendWhitelist: { getActiveAuthorization: async (_account: string, sender: string) => sender === 'friend' ? { grantId: 'g', version: 2 } as never : null },
    workspace: { inspect: async () => ({ status: 'available' as const, version: 1, path: 'C:\\w' }) },
    taskChat,
    conversations: { listTurnMessages: async () => rows.map((item) => ({ messageId: item.messageId })) as never },
  });
  return { wiring, wakes, taskChat };
}

describe('conversation wiring', () => {
  it('wakeTurnTasks wakes the matched Turn messages, not the Primary Admin message, with chatAnswered for a completed job', async () => {
    const { wiring, wakes } = setup();
    await wiring.wakeTurnTasks({ jobId: 'j', turnId: 't', accountId: 'a', chatId: 'chat', status: 'completed' });
    expect(wakes).toEqual([{ messageId: 'm1', taskIds: ['t-m1'], chatAnswered: true }]);
  });

  it('wakeTurnTasks wakes without chatAnswered when the job did not complete', async () => {
    const { wiring, wakes } = setup();
    await wiring.wakeTurnTasks({ jobId: 'j', turnId: 't', accountId: 'a', chatId: 'chat', status: 'failed' });
    expect(wakes.map((item) => item.chatAnswered)).toEqual([false]);
  });

  it('resolveAdmission names the Primary Admin in the decision and gives a friend the grant', async () => {
    const { wiring } = setup();
    expect(await wiring.resolveAdmission({ accountId: 'a', chatId: 'chat' }, 'admin')).toMatchObject({ eligible: true, primaryAdminSenderId: 'admin' });
    const friend = await wiring.resolveAdmission({ accountId: 'a', chatId: 'chat' }, 'friend');
    expect(friend).toMatchObject({ eligible: true, authorization: { directGrantId: 'g', directGrantVersion: 2 } });
    expect(friend).not.toHaveProperty('primaryAdminSenderId');
    expect(await wiring.resolveAdmission({ accountId: 'a', chatId: 'chat' }, 'stranger')).toBeNull();
  });
});
