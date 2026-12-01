import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { createTestDatabase } from './test-database.js';
import { captureRuleTodoSafely, captureTodo, captureTodoSafely, TodoError, TodoRepository, todoText } from './todo-repository.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

const ADMIN = `u${'a'.repeat(32)}`;
const AGENT = `u${'b'.repeat(32)}`;
const MEMBER = 'member-1';

database('todo repository', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let todos: TodoRepository;
  const message = async (accountId: string, id: string, input: { sender: string; text?: string; chatType?: string; chatId?: string; mentions?: string[]; replyTo?: string | null }) => {
    await pool.query(`INSERT INTO messages(account_id,message_id,event_id,chat_type,chat_id,sender_id,kind,text_content,reply_to_message_id,mention_ids,ingestion_source,occurred_at,raw)
      VALUES ($1,$2,$3,$4,$5,$6,'text',$7,$8,$9::jsonb,'live',now(),'{}')`,
    [accountId, id, `event-${id}`, input.chatType ?? 'group', input.chatId ?? 'g1', input.sender, input.text ?? 'hello', input.replyTo ?? null, JSON.stringify(input.mentions ?? [])]);
  };
  const capture = (accountId: string, id: string, chatType = 'group', chatId = 'g1') => captureTodo(pool, { accountId, chatType, chatId, messageId: id });

  beforeEach(async () => {
    ({ pool, close } = await createTestDatabase());
    todos = new TodoRepository(pool);
    await pool.query("INSERT INTO line_accounts(account_id) VALUES ('agent'), ('admin')");
    await pool.query("UPDATE line_accounts SET product_role='AGENT', own_mid=$1 WHERE account_id='agent'", [AGENT]);
    await pool.query("UPDATE line_accounts SET product_role='PRIMARY_ADMIN', own_mid=$1 WHERE account_id='admin'", [ADMIN]);
    await pool.query("INSERT INTO account_administrators(account_id,chat_type,chat_id,user_id,role) VALUES ('agent','direct',$1,$1,'PRIMARY_ADMIN')", [ADMIN]);
    for (const accountId of ['agent', 'admin']) {
      await pool.query("INSERT INTO conversations(account_id,chat_type,chat_id,title) VALUES ($1,'group','g1','Group One'), ($1,'direct','d1','Direct')", [accountId]);
    }
  });
  afterEach(async () => { await close?.(); });

  it('captures a pending candidate for a mention of the admin and a reply to the admin, and nothing else', async () => {
    await message('agent', 'm-admin-mention', { sender: MEMBER, mentions: [ADMIN] });
    await message('agent', 'm-all', { sender: MEMBER, mentions: ['@all'] });
    await message('agent', 'admin-says', { sender: ADMIN });
    await message('agent', 'm-reply', { sender: MEMBER, replyTo: 'admin-says' });
    await message('agent', 'm-plain', { sender: MEMBER, mentions: ['someone-else'] });
    await message('agent', 'm-reply-other', { sender: MEMBER, replyTo: 'm-plain' });
    await message('agent', 'm-from-admin', { sender: ADMIN, mentions: ['@all'] });
    await message('agent', 'm-from-agent', { sender: AGENT, mentions: [ADMIN] });
    await message('agent', 'm-direct', { sender: MEMBER, mentions: [ADMIN], chatType: 'direct', chatId: 'd1' });
    const counts = await Promise.all(['m-admin-mention', 'm-all', 'm-reply', 'm-plain', 'm-reply-other', 'm-from-admin', 'm-from-agent'].map((id) => capture('agent', id)));
    expect(counts).toEqual([1, 0, 1, 0, 0, 0, 0]);
    expect(await capture('agent', 'm-direct', 'direct', 'd1')).toBe(0);
    const rows = (await pool.query('SELECT source_message_id, source, status, sender_id FROM todos ORDER BY source_message_id')).rows.map((row) => [row.source_message_id, row.source, row.status, row.sender_id]);
    expect(rows).toEqual([['m-admin-mention', 'mention', 'pending', MEMBER], ['m-reply', 'reply', 'pending', MEMBER]]);
    expect(await todos.list()).toEqual([]);
    expect(await todos.openCount()).toBe(0);
  });

  it('settles a pending todo from the judge and lists a skipped todo only on request', async () => {
    await message('agent', 'before-1', { sender: 'member-2', text: 'earlier talk' });
    await message('agent', 'admin-says', { sender: ADMIN, text: 'who can check?' });
    await message('agent', 'cand-1', { sender: MEMBER, text: 'I can check', replyTo: 'admin-says' });
    await message('agent', 'cand-2', { sender: MEMBER, text: 'haha', mentions: [ADMIN] });
    await capture('agent', 'cand-1');
    await capture('agent', 'cand-2');
    const first = (await todos.nextPending())!;
    expect(first.sourceMessageId).toBe('cand-1');
    expect((await todos.nextPending([first.todoId]))!.sourceMessageId).toBe('cand-2');
    const context = (await todos.judgeContext(first))!;
    expect(context.candidate.text).toBe('I can check');
    expect(context.quoted).toMatchObject({ senderId: ADMIN, text: 'who can check?' });
    expect(context.before.map((item) => item.text)).toEqual(['earlier talk', 'who can check?']);
    expect(await todos.settleJudged(first.todoId, true, 'asks the admin')).toBe(true);
    expect(await todos.settleJudged(first.todoId, false, 'again')).toBe(false);
    const second = (await todos.nextPending())!;
    expect(await todos.settleJudged(second.todoId, false, 'banter')).toBe(true);
    expect(await todos.nextPending()).toBeNull();
    expect((await todos.list()).map((todo) => [todo.sourceMessageId, todo.status, todo.judgeReason])).toEqual([['cand-1', 'open', 'asks the admin']]);
    expect((await todos.list({ status: 'skipped' })).map((todo) => [todo.sourceMessageId, todo.closedAt, todo.judgeReason])).toEqual([['cand-2', null, 'banter']]);
    expect(await todos.openCount()).toBe(1);
    // A skipped todo only moves to open; a pending todo does not change.
    await expect(todos.update(second.todoId, 'done')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await todos.update(second.todoId, 'open')).toMatchObject({ status: 'open', closedAt: null });
    await pool.query("UPDATE todos SET status = 'pending', judge_reason = NULL WHERE todo_id = $1", [second.todoId]);
    await expect(todos.update(second.todoId, 'open')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // The purge deletes a skipped todo that is older than the retention.
    await todos.settleJudged(second.todoId, false, 'banter');
    await pool.query("UPDATE todos SET created_at = now() - interval '91 days' WHERE todo_id = $1", [second.todoId]);
    expect(await todos.purgeClosed()).toBe(1);
  });

  it('keeps one todo for a message that both accounts receive', async () => {
    await message('agent', 'shared', { sender: MEMBER, mentions: [ADMIN], text: 'please check' });
    await message('admin', 'shared', { sender: MEMBER, mentions: [ADMIN], text: 'please check' });
    expect(await capture('agent', 'shared')).toBe(1);
    expect(await capture('admin', 'shared')).toBe(0);
    expect((await pool.query('SELECT count(*) AS count FROM todos')).rows[0].count).toBe('1');
  });

  it('skips the capture when the setting is off and works again when it is on', async () => {
    await message('agent', 'm1', { sender: MEMBER, mentions: [ADMIN] });
    expect(await todos.getAutoCapture()).toBe(true);
    await todos.setAutoCapture(false);
    expect(await todos.getAutoCapture()).toBe(false);
    expect(await capture('agent', 'm1')).toBe(0);
    await todos.setAutoCapture(true);
    expect(await capture('agent', 'm1')).toBe(1);
  });

  it('never aborts the ingress transaction when a capture fails', async () => {
    await message('agent', 'boom', { sender: MEMBER, mentions: [ADMIN] });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('CREATE TEMP TABLE probe (id integer)');
      // The todos table is gone inside this transaction, so the insert of the capture fails.
      await client.query('DROP TABLE todos CASCADE');
      expect(await captureTodoSafely(client, { accountId: 'agent', chatType: 'group', chatId: 'g1', messageId: 'boom' })).toBe(0);
      await client.query('INSERT INTO probe VALUES (1)');
      expect(await captureRuleTodoSafely(client, { accountId: 'agent', chatType: 'group', chatId: 'g1', messageId: 'x', senderId: MEMBER, text: 't', kind: 'text', scheduleId: '00000000-0000-4000-8000-000000000001' })).toBe(0);
      await client.query('INSERT INTO probe VALUES (2)');
      expect((await client.query('SELECT count(*) AS count FROM probe')).rows[0].count).toBe('2');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  it('adds, deduplicates, filters, updates and purges todos', async () => {
    await message('agent', 'm1', { sender: MEMBER, text: 'first' });
    expect(await todos.add({ chat: { accountId: 'agent', chatType: 'group', chatId: 'g1' }, text: '  call back  ', source: 'admin' })).toMatchObject({ created: true, todo: { text: 'call back', source: 'admin', senderId: null } });
    const first = await todos.add({ chat: { accountId: 'agent', chatType: 'group', chatId: 'g1' }, text: 'Reply to this', source: 'agent', sourceMessageId: 'm1', jobId: null });
    expect(first).toMatchObject({ created: true, todo: { senderId: MEMBER, sourceMessageId: 'm1', source: 'agent' } });
    const again = await todos.add({ chat: { accountId: 'agent', chatType: 'group', chatId: 'g1' }, text: 'Other words', source: 'agent', sourceMessageId: 'm1' });
    expect(again).toMatchObject({ created: false, todo: { todoId: first.todo.todoId, text: 'Reply to this' } });
    await expect(todos.add({ chat: { accountId: 'agent', chatType: 'group', chatId: 'nope' }, text: 'x', source: 'admin' })).rejects.toMatchObject({ code: 'NO_CHAT' });
    await expect(todos.add({ chat: { accountId: 'agent', chatType: 'group', chatId: 'g1' }, text: 'x', source: 'agent', sourceMessageId: 'missing' })).rejects.toBeInstanceOf(TodoError);
    expect(await todos.openCount()).toBe(2);

    const done = await todos.update(first.todo.todoId, 'done');
    expect(done).toMatchObject({ status: 'done' });
    expect(done.closedAt).not.toBeNull();
    expect((await todos.list({ status: 'open' }))).toHaveLength(1);
    expect((await todos.list({ status: 'done' }))).toHaveLength(1);
    expect((await todos.list({ chat: { chatType: 'group', chatId: 'g1' } }))).toHaveLength(2);
    expect((await todos.list({ chat: { chatType: 'room', chatId: 'g1' } }))).toHaveLength(0);
    expect((await todos.list({ since: new Date(Date.now() + 60_000).toISOString() }))).toHaveLength(0);
    expect((await todos.list({}, ['admin']))).toHaveLength(0);
    expect((await todos.update(first.todo.todoId, 'open')).closedAt).toBeNull();
    await expect(todos.update('00000000-0000-4000-8000-000000000009', 'done')).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await todos.update(first.todo.todoId, 'dismissed');
    await pool.query("UPDATE todos SET closed_at = now() - interval '91 days' WHERE todo_id = $1", [first.todo.todoId]);
    expect(await todos.purgeClosed()).toBe(1);
    expect(await todos.get(first.todo.todoId)).toBeNull();
    const page = await todos.page({ status: 'open' });
    expect(page).toMatchObject({ openCount: 1, chats: [{ chatType: 'group', chatId: 'g1', chatTitle: 'Group One' }] });
  });

  it('cuts the text to 500 characters and labels a message without text', () => {
    expect(Array.from(todoText('x'.repeat(600))).length).toBe(500);
    expect(todoText('😀'.repeat(501))).toBe('😀'.repeat(500));
    expect(todoText('', 'image')).toBe('[image]');
  });
});
