import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { AgentScheduleCreateInputSchema } from '@line-agent/contracts';
import { AccountRepository } from './account-repository.js';
import { AdminRepository } from './admin-repository.js';
import { resolveSendTarget } from './account-ref.js';
import { AgentPermissionRepository } from './agent-permissions.js';
import { AgentRepository } from './agent-repository.js';
import { AgentScheduleRepository } from './agent-schedule-repository.js';
import { AgentTaskRepository } from './agent-task-repository.js';
import { ChatNotesRepository } from './chat-notes-repository.js';
import { ExternalSessionRepository } from './external-session-repository.js';
import { FriendWhitelistRepository } from './friend-whitelist-repository.js';
import { MessageRepository } from './message-repository.js';
import { SettingsRepository } from './settings-repository.js';
import { createTestDatabase } from './test-database.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const mid = (letter: string) => `u${letter.repeat(32)}`;
const WORKSPACE = 'C:\\work';
const AGENT_LAYER_TABLES = ['line_friend_whitelist_grants', 'agent_schedules', 'agent_task_triggers', 'agent_chat_settings', 'chat_folders',
  'chat_notes_versions', 'external_sessions', 'external_session_watches', 'agent_sessions', 'account_administrators', 'account_administrator_versions'];

database('Agent account replacement without a data rewrite', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  beforeAll(async () => { ({ pool, close } = await createTestDatabase()); });
  afterAll(async () => close?.());

  it('keeps every Agent-layer item working for the new Agent account and gives the former account none', async () => {
    const accounts = new AccountRepository(pool);
    const login = async (accountId: string, ownMid: string) => {
      const epoch = (await accounts.getControlState()).controlEpoch;
      await accounts.activateControl(accountId, epoch);
      await accounts.bindWorker({ accountId, workerInstanceId: `w-${accountId}`, controlEpoch: epoch });
      expect(await accounts.applyWorkerLogin({ accountId, workerInstanceId: `w-${accountId}`, controlEpoch: epoch }, ownMid, 'Agent')).toBe(true);
    };
    const a = (await accounts.reserveAccountSlot()).accountId;
    await login(a, mid('a'));
    const adminMid = mid('d');
    expect(await accounts.bindPrimaryAdministrator(a, adminMid, adminMid)).toBe(true);
    await pool.query("INSERT INTO conversations(account_id,chat_type,chat_id,title) VALUES ($1,'group','g1','Group')", [a]);

    // One item of each Agent-layer store, written for the Agent account A through the repositories.
    const grants = new FriendWhitelistRepository(pool);
    await grants.activate(a, mid('e'));
    const schedules = new AgentScheduleRepository(pool);
    const target = { accountId: a, chatType: 'group' as const, chatId: 'g1', title: 'Group' };
    const schedule = await schedules.create(AgentScheduleCreateInputSchema.parse({ title: 'Daily', prompt: 'p', provider: 'claude',
      recurrence: { kind: 'daily', time: '09:00' }, timezone: 'Asia/Taipei', targets: [target], task: { type: 'custom' },
      window: { mode: 'since_last_run' }, delivery: { mode: 'record_only' }, jitterMinutes: 0, enabled: true }));
    await schedules.create(AgentScheduleCreateInputSchema.parse({ title: 'Forward', provider: 'claude', recurrence: { kind: 'message' },
      targets: [target], task: { type: 'message_forward', match: { mode: 'contains', keywords: ['hello'] } },
      delivery: { mode: 'line_target', target: { ...target, chatId: 'destination' } } }));
    const tasks = new AgentTaskRepository(pool);
    const task = await tasks.createTask({ goal: 'goal', provider: 'claude', actor: { kind: 'admin' }, now: new Date() });
    await tasks.setTrigger(task.taskId, { kind: 'message', filter: { chats: [{ accountId: a, chatType: 'group', chatId: 'g1' }] } }, { kind: 'agent' }, new Date());
    const settings = new SettingsRepository(pool);
    await settings.setConversationAgent({ accountId: a, chatType: 'group', chatId: 'g1', enabled: true, provider: 'codex' });
    const permissions = new AgentPermissionRepository(pool);
    const folder = await permissions.ensureChatFolder(a, 'group', 'g1', 'test');
    const notes = new ChatNotesRepository(pool);
    await notes.write({ folderId: folder.folderId, text: 'work note', baseVersion: 0, author: 'agent' });
    const sessions = new ExternalSessionRepository(pool);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await sessions.upsertSession(client, { sessionKey: 'session-key-0001', label: 'Build' });
      await client.query('COMMIT');
    } finally { client.release(); }
    await sessions.openOrExtendWatch({ sessionKey: 'session-key-0001', chatId: 'contact-1' });
    const agents = new AgentRepository(pool);
    const sessionKey = { chatType: 'group' as const, chatId: 'g1', provider: 'codex' as const, workspacePath: WORKSPACE };
    expect(await agents.bindSession({ accountId: a, ...sessionKey, sourceType: 'line', externalSessionId: 'ext-1', generation: 0 })).toBe(true);

    // Replace the Agent account through the app path, then check that no item row changed.
    const snapshot = async () => Promise.all(AGENT_LAYER_TABLES.map(async (table) =>
      (await pool.query<{ r: string }>(`SELECT row_to_json(t)::text AS r FROM ${table} t ORDER BY r`)).rows.map((row) => row.r)));
    const before = await snapshot();
    const epoch = (await accounts.getControlState()).controlEpoch;
    await accounts.revokeControl(epoch);
    await accounts.clearStoppedWorkerBinding({ accountId: a, workerInstanceId: `w-${a}`, controlEpoch: epoch });
    await accounts.setConnectionStatus(a, 'disconnected');
    const replaced = await accounts.replaceAgentAccount(a, (await accounts.getControlState()).controlEpoch);
    if (!replaced.ok) throw new Error(replaced.code);
    const b = replaced.account.accountId;
    expect(await snapshot()).toEqual(before);
    await login(b, mid('b'));
    await pool.query("INSERT INTO conversations(account_id,chat_type,chat_id,title) VALUES ($1,'group','g1','Group')", [b]);

    // The new Agent account B holds each item.
    expect(await grants.getActiveAuthorization(b, mid('e'))).not.toBeNull();
    const stored = (await schedules.get(schedule.scheduleId))!.targets[0]!;
    expect(await resolveSendTarget(pool, stored)).toMatchObject({ accountId: b, chatId: 'g1' });
    const probe = { chatType: 'group', chatId: 'g1', senderId: mid('f'), mentionIds: [], replyToMessageId: null, text: 'hello' };
    expect(await tasks.matchesOpenTaskTrigger({ ...probe, accountId: b })).toBe(true);
    expect(await settings.getConversationAgent({ accountId: b, chatType: 'group', chatId: 'g1' })).toEqual({ enabled: true, provider: 'codex' });
    const folderOfB = await permissions.getChatFolderForConversation(b, 'group', 'g1');
    expect(folderOfB?.folderId).toBe(folder.folderId);
    expect((await notes.current(folder.folderId)).text).toBe('work note');
    expect((await sessions.findSessionForContactMessage({ accountId: b, chatId: 'contact-1' }))?.sessionKey).toBe('session-key-0001');
    expect(await agents.lookupSession({ accountId: b, ...sessionKey })).toMatchObject({ externalSessionId: 'ext-1' });
    const admins = new AdminRepository(pool);
    expect(await admins.isPrimaryAdministrator(b, adminMid, adminMid)).toBe(true);
    const messages = new MessageRepository(pool);
    const state = (await accounts.getControlState()).controlEpoch;
    const cursor = (revision: string) => ({ version: 1 as const, revision, globalRev: '0', individualRev: '0' });
    const batch = { type: 'batch' as const, accountId: b, workerInstanceId: `w-${b}`, controlEpoch: state, batchId: 'b1',
      cursorBefore: cursor('0'), cursorAfter: cursor('1'),
      envelopes: [{ accountId: b, eventId: 'e1', chatType: 'group' as const, chatId: 'g1', senderId: mid('f'), messageId: 'm1', kind: 'text' as const,
        text: 'hello', mentionIds: [], mentionRanges: [], replyToMessageId: null, ingestion: { source: 'live' as const, cursor: null },
        occurredAt: new Date(Date.now() + 1000).toISOString(), raw: {}, attachments: [] }] };
    await messages.prepareBatchConversations(batch);
    await messages.ingestBatchSource(batch, new Set(), true);
    expect((await pool.query('SELECT count(*) FROM agent_schedule_forward_work WHERE account_id = $1', [b])).rows[0].count).toBe('1');

    // The former Agent account A has none of the Agent-only items.
    expect(await grants.getActiveAuthorization(a, mid('e'))).toBeNull();
    expect(await tasks.matchesOpenTaskTrigger({ ...probe, accountId: a })).toBe(false);
    expect(await settings.getConversationAgent({ accountId: a, chatType: 'group', chatId: 'g1' })).toBeNull();
    expect(await permissions.getChatFolderForConversation(a, 'group', 'g1')).toBeNull();
    expect(await sessions.findSessionForContactMessage({ accountId: a, chatId: 'contact-1' })).toBeNull();
    expect(await agents.lookupSession({ accountId: a, ...sessionKey })).toBeNull();
    expect(await admins.isPrimaryAdministrator(a, adminMid, adminMid)).toBe(false);
  });
});
