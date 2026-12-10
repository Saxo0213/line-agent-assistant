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
    await pool.query("INSERT INTO account_administrators(chat_type,chat_id,user_id,role) VALUES ('direct',$1,$1,'PRIMARY_ADMIN')", [ADMIN]);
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

  it('merges the open todos of one sender: the group is listed and counted once, and a closed group takes no merge', async () => {
    const open = async (id: string, sender = MEMBER, text = id) => {
      await message('agent', id, { sender, text, mentions: [ADMIN] });
      await capture('agent', id);
      const todo = (await todos.nextPending())!;
      await todos.settleJudged(todo.todoId, true, 'ok');
      return todo.todoId;
    };
    const first = await open('a1', MEMBER, 'Can you sign?');
    await open('other', 'member-2', 'Other sender');
    const second = await open('a2', MEMBER, 'Please sign today');
    const context = (await todos.mergeContext(second))!;
    expect(context.existingTodoId).toBe(first);
    expect(context.existing.map((item) => item.text)).toEqual(['Can you sign?']);
    expect(context.candidate.text).toBe('Please sign today');
    expect(await todos.mergeContext(await open('b1', 'member-3'))).toBeNull();
    expect(await todos.mergeTodo(second, first, 'member-1：sign the form')).toBe(true);
    const third = await open('a3', MEMBER, 'Still waiting');
    expect((await todos.mergeContext(third))!.existing.map((item) => item.text)).toEqual(['Can you sign?', 'Please sign today']);
    expect(await todos.mergeTodo(third, first, 'x'.repeat(600))).toBe(true);
    const listed = await todos.list();
    expect(listed.map((todo) => todo.sourceMessageId).sort()).toEqual(['a1', 'b1', 'other']);
    expect(await todos.openCount()).toBe(3);
    const group = listed.find((todo) => todo.todoId === first)!;
    expect(Array.from(group.text)).toHaveLength(500);
    expect(group.merged!.map((message) => [message.sourceMessageId, message.text])).toEqual([['a1', 'Can you sign?'], ['a2', 'Please sign today'], ['a3', 'Still waiting']]);
    expect((await todos.page()).chats).toHaveLength(1);
    // A merged todo does not change alone; the group changes as one and takes no merge while it is closed.
    await expect(todos.update(second, 'done')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await todos.update(first, 'done')).toMatchObject({ status: 'done', merged: [{}, {}, {}] });
    expect(await todos.openCount()).toBe(2);
    const late = await open('a4');
    expect(await todos.mergeContext(late)).toBeNull();
    expect(await todos.mergeTodo(late, first, 'late')).toBe(false);
    // The merged todos go with the group.
    await pool.query("UPDATE todos SET closed_at = now() - interval '91 days' WHERE todo_id = $1", [first]);
    expect(await todos.purgeClosed()).toBe(1);
    expect((await pool.query("SELECT count(*)::int AS n FROM todos WHERE status = 'merged'")).rows[0].n).toBe(0);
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

  it('a community has todos: a rule todo is stored and listed, and the admin-mention capture ignores a community', async () => {
    const chatId = `m${'1'.repeat(32)}`;
    const sender = `p${'2'.repeat(32)}`;
    await pool.query("INSERT INTO conversations(account_id,chat_type,chat_id,title) VALUES ('agent','community',$1,'Community One')", [chatId]);
    await message('agent', 'c-rule', { sender, chatType: 'community', chatId, mentions: [ADMIN] });
    const scheduleId = (await pool.query<{ schedule_id: string }>(
      `INSERT INTO agent_schedules (title, prompt, provider, recurrence_kind, recurrence) VALUES ('t','p','claude','daily','{"kind":"daily","time":"09:00"}') RETURNING schedule_id`)).rows[0]!.schedule_id;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      expect(await captureRuleTodoSafely(client, { accountId: 'agent', chatType: 'community', chatId, messageId: 'c-rule', senderId: sender, text: 'follow up', kind: 'text',
        scheduleId })).toBe(1);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect((await pool.query("SELECT chat_type, source, sender_id FROM todos WHERE chat_id = $1", [chatId])).rows).toEqual([{ chat_type: 'community', source: 'rule', sender_id: sender }]);
    // The automatic capture matches the Talk MID of the admin; a community sender is never mapped to a Talk MID.
    expect(await capture('agent', 'c-rule', 'community', chatId)).toBe(0);
    expect(await todos.add({ chat: { accountId: 'agent', chatType: 'community', chatId }, text: 'by hand', source: 'admin' })).toMatchObject({ created: true, todo: { chatType: 'community' } });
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
    expect((await todos.list({ sender: MEMBER })).map((item) => item.todoId)).toEqual([first.todo.todoId]);
    expect((await todos.list({ sender: 'nobody' }))).toHaveLength(0);
    expect((await todos.page({ chat: { chatType: 'group', chatId: 'g1' } })).senders).toMatchObject([{ senderId: MEMBER }]);
    expect((await todos.page({ sender: MEMBER })).senders).toEqual([]);
    await expect(todos.update('00000000-0000-4000-8000-000000000009', 'done')).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await todos.update(first.todo.todoId, 'dismissed');
    await pool.query("UPDATE todos SET closed_at = now() - interval '91 days' WHERE todo_id = $1", [first.todo.todoId]);
    expect(await todos.purgeClosed()).toBe(1);
    expect(await todos.get(first.todo.todoId)).toBeNull();
    const page = await todos.page({ status: 'open' });
    expect(page).toMatchObject({ openCount: 1, chats: [{ chatType: 'group', chatId: 'g1', chatTitle: 'Group One' }] });
  });

  it('archives a todo, lists it in the history and never purges it', async () => {
    const chat = { accountId: 'agent', chatType: 'group' as const, chatId: 'g1' };
    const kept = (await todos.add({ chat, text: 'Keep me', source: 'admin' })).todo;
    const dropped = (await todos.add({ chat, text: 'Drop me', source: 'admin' })).todo;
    const archived = await todos.update(kept.todoId, 'archived');
    expect(archived).toMatchObject({ status: 'archived' });
    expect(archived.closedAt).not.toBeNull();
    await todos.update(dropped.todoId, 'dismissed');
    expect(await todos.openCount()).toBe(0);
    expect((await todos.list({ status: 'archived' })).map((item) => item.todoId)).toEqual([kept.todoId]);
    expect((await todos.list({ status: 'history' })).map((item) => item.status).sort()).toEqual(['archived', 'dismissed']);
    expect((await todos.list({ status: 'open' }))).toHaveLength(0);
    await pool.query("UPDATE todos SET closed_at = now() - interval '400 days'");
    expect(await todos.purgeClosed()).toBe(1);
    expect(await todos.get(kept.todoId)).not.toBeNull();
    expect((await todos.update(kept.todoId, 'open')).closedAt).toBeNull();
  });

  it('cuts the text to 500 characters and labels a message without text', () => {
    expect(Array.from(todoText('x'.repeat(600))).length).toBe(500);
    expect(todoText('😀'.repeat(501))).toBe('😀'.repeat(500));
    expect(todoText('', 'image')).toBe('[image]');
  });
});
