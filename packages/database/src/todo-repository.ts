import { TODO_LIST_MAX, TODO_RETENTION_DAYS, TODO_TEXT_MAX, type Todo, type TodoChat, type TodoChatType, type TodoListFilter, type TodoPage, type TodoSource, type TodoStatus } from '@line-agent/contracts';
import type { Pool, PoolClient } from 'pg';
import { CONVERSATION_TITLE_SQL, PEER_CONTACT_JOIN, SENDER_CONTACT_JOIN, SENDER_NAME_SQL } from './name-resolution.js';

type Queryable = Pick<PoolClient, 'query'>;

/** App setting of the automatic capture. Value: {"enabled": boolean}. A missing or malformed row means true. */
export const TODO_AUTO_CAPTURE_KEY = 'todo_auto_capture';

export type TodoErrorCode = 'NO_CHAT' | 'NO_MESSAGE' | 'NOT_FOUND';
export class TodoError extends Error {
  constructor(public readonly code: TodoErrorCode, message: string) {
    super(message);
    this.name = 'TodoError';
  }
}

interface TodoRow {
  todo_id: string; account_id: string; chat_type: TodoChatType; chat_id: string; source_message_id: string | null; sender_id: string | null;
  source: TodoSource; schedule_id: string | null; job_id: string | null; text: string; status: TodoStatus;
  created_at: Date; updated_at: Date; closed_at: Date | null; chat_title: string | null; sender_name: string | null;
}

/**
 * One todo with the chat title and the sender name from the shared name resolution. The derived table `m` gives the name fragments the
 * columns that they read from a message row (the sender and the chat of the todo).
 */
const TODO_SELECT = `SELECT t.todo_id, t.account_id, t.chat_type, t.chat_id, t.source_message_id, t.sender_id, t.source, t.schedule_id, t.job_id,
    t.text, t.status, t.created_at, t.updated_at, t.closed_at, ${CONVERSATION_TITLE_SQL} AS chat_title, ${SENDER_NAME_SQL} AS sender_name
  FROM todos t
  JOIN line_accounts la ON la.account_id = t.account_id
  CROSS JOIN LATERAL (SELECT t.account_id AS account_id, t.chat_type AS chat_type, t.chat_id AS chat_id, t.sender_id AS sender_id) m
  LEFT JOIN conversations c ON c.account_id = t.account_id AND c.chat_type = t.chat_type AND c.chat_id = t.chat_id
  LEFT JOIN conversation_members cm ON cm.account_id = t.account_id AND cm.chat_type = t.chat_type AND cm.chat_id = t.chat_id AND cm.member_id = t.sender_id
  ${SENDER_CONTACT_JOIN}
  ${PEER_CONTACT_JOIN}`;

function toTodo(row: TodoRow): Todo {
  return {
    todoId: row.todo_id, accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id, chatTitle: row.chat_title,
    sourceMessageId: row.source_message_id, senderId: row.sender_id, senderName: row.sender_name, source: row.source,
    scheduleId: row.schedule_id, jobId: row.job_id, text: row.text, status: row.status,
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), closedAt: row.closed_at ? row.closed_at.toISOString() : null,
  };
}

/** At most TODO_TEXT_MAX characters (code points, like the database check). A text without characters gets a label of the message kind. */
export function todoText(text: string | null | undefined, kind?: string | null): string {
  const trimmed = (text ?? '').trim();
  if (trimmed === '') return kind && kind !== 'text' ? `[${kind}]` : '[...]';
  return Array.from(trimmed).slice(0, TODO_TEXT_MAX).join('');
}

export interface InsertTodoInput {
  accountId: string; chatType: TodoChatType; chatId: string; sourceMessageId: string | null; senderId: string | null;
  source: TodoSource; text: string; scheduleId?: string | null; jobId?: string | null;
}

/** Inserts one todo. A todo for the same message exists already: nothing is written. Returns the id of the new todo, or null. */
export async function insertTodo(client: Queryable, input: InsertTodoInput): Promise<string | null> {
  const result = await client.query<{ todo_id: string }>(
    `INSERT INTO todos (account_id, chat_type, chat_id, source_message_id, sender_id, source, schedule_id, job_id, text)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (chat_type, chat_id, source_message_id) WHERE source_message_id IS NOT NULL DO NOTHING
     RETURNING todo_id`,
    [input.accountId, input.chatType, input.chatId, input.sourceMessageId, input.senderId, input.source, input.scheduleId ?? null, input.jobId ?? null, input.text]);
  return result.rows[0]?.todo_id ?? null;
}

/** A missing or malformed row means true. */
export async function readTodoAutoCapture(client: Queryable): Promise<boolean> {
  const row = (await client.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [TODO_AUTO_CAPTURE_KEY])).rows[0];
  const value = row?.value;
  return !(typeof value === 'object' && value !== null && (value as { enabled?: unknown }).enabled === false);
}

/** The message that an ingress path stored. */
export interface TodoCaptureSource { accountId: string; chatType: string; chatId: string; messageId: string }

/**
 * Automatic capture (docs/design/group-todos.md section 2). Called inside a fresh, authorized ingress transaction after the message row
 * is stored. A live message of a group or room becomes a todo when it mentions the Primary Admin or everyone ('@all'), or replies to a
 * message of the Primary Admin. The messages of the Primary Admin and of the Agent account never become todos. Returns 1 when a todo was written.
 */
export async function captureTodo(client: Queryable, source: TodoCaptureSource): Promise<number> {
  if (source.chatType !== 'group' && source.chatType !== 'room') return 0;
  if (!(await readTodoAutoCapture(client))) return 0;
  const message = (await client.query<{ sender: string | null; text: string; kind: string; mention_ids: unknown; own_mid: string | null;
    agent_mid: string | null; admin_mid: string; replies_to_admin: boolean }>(
    `SELECT m.sender_id sender, COALESCE(m.text_content, '') text, m.kind, m.mention_ids, la.own_mid,
       (SELECT own_mid FROM line_accounts WHERE product_role = 'AGENT') agent_mid, admin.user_id admin_mid,
       EXISTS (SELECT 1 FROM messages r WHERE r.account_id = m.account_id AND r.chat_type = m.chat_type AND r.chat_id = m.chat_id
         AND r.message_id = m.reply_to_message_id AND r.sender_id = admin.user_id) replies_to_admin
     FROM messages m
     JOIN line_accounts la ON la.account_id = m.account_id AND la.product_role IN ('AGENT', 'PRIMARY_ADMIN')
     JOIN LATERAL (SELECT ad.user_id FROM account_administrators ad JOIN line_accounts ag ON ag.account_id = ad.account_id AND ag.product_role = 'AGENT'
       WHERE ad.role = 'PRIMARY_ADMIN' LIMIT 1) admin ON true
     WHERE m.account_id = $1 AND m.chat_type = $2 AND m.chat_id = $3 AND m.message_id = $4
       AND COALESCE(m.content->>'type', '') <> 'unsent' AND NOT (m.raw ? 'sourceDeleted')`,
    [source.accountId, source.chatType, source.chatId, source.messageId])).rows[0];
  if (!message || !message.sender) return 0;
  if (message.sender === message.admin_mid || message.sender === message.agent_mid || message.sender === message.own_mid) return 0;
  const mentionIds = Array.isArray(message.mention_ids) ? message.mention_ids.filter((id): id is string => typeof id === 'string') : [];
  const kind: TodoSource | null = mentionIds.includes(message.admin_mid) || mentionIds.includes('@all') ? 'mention' : message.replies_to_admin ? 'reply' : null;
  if (!kind) return 0;
  const id = await insertTodo(client, { accountId: source.accountId, chatType: source.chatType, chatId: source.chatId, sourceMessageId: source.messageId,
    senderId: message.sender, source: kind, text: todoText(message.text, message.kind) });
  return id ? 1 : 0;
}

/** Runs a capture under a SAVEPOINT: a failure rolls back to the savepoint and never aborts the ingress transaction. The error is dropped. */
async function underSavepoint(client: Queryable, run: () => Promise<number>): Promise<number> {
  await client.query('SAVEPOINT todo_capture');
  try {
    const count = await run();
    await client.query('RELEASE SAVEPOINT todo_capture');
    return count;
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT todo_capture').catch(() => undefined);
    await client.query('RELEASE SAVEPOINT todo_capture').catch(() => undefined);
    return 0;
  }
}

export function captureTodoSafely(client: Queryable, source: TodoCaptureSource): Promise<number> {
  return underSavepoint(client, () => captureTodo(client, source));
}

/** A todo of a matching `todo` action of a forwarding rule. A direct chat has no todos. */
export function captureRuleTodoSafely(client: Queryable, input: { accountId: string; chatType: string; chatId: string; messageId: string; senderId: string;
  text: string; kind: string; scheduleId: string }): Promise<number> {
  if (input.chatType !== 'group' && input.chatType !== 'room') return Promise.resolve(0);
  const chatType = input.chatType;
  return underSavepoint(client, async () => (await insertTodo(client, { accountId: input.accountId, chatType, chatId: input.chatId, sourceMessageId: input.messageId,
    senderId: input.senderId, source: 'rule', text: todoText(input.text, input.kind), scheduleId: input.scheduleId })) ? 1 : 0);
}

export class TodoRepository {
  constructor(private readonly pool: Pool) {}

  /** The todos that match the filter, newest first (at most TODO_LIST_MAX). `accountIds` limits the todos to those accounts. */
  async list(filter: TodoListFilter = {}, accountIds?: readonly string[]): Promise<Todo[]> {
    const values: unknown[] = [];
    const where: string[] = [];
    if (filter.status) { values.push(filter.status); where.push(`t.status = $${values.length}`); }
    if (filter.since) { values.push(filter.since); where.push(`t.created_at >= $${values.length}::timestamptz`); }
    if (filter.chat) { values.push(filter.chat.chatType, filter.chat.chatId); where.push(`t.chat_type = $${values.length - 1} AND t.chat_id = $${values.length}`); }
    if (accountIds) { values.push([...accountIds]); where.push(`t.account_id = ANY($${values.length}::text[])`); }
    values.push(TODO_LIST_MAX);
    const rows = (await this.pool.query<TodoRow>(
      `${TODO_SELECT} ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY t.created_at DESC, t.todo_id DESC LIMIT $${values.length}`, values)).rows;
    return rows.map(toTodo);
  }

  async get(todoId: string): Promise<Todo | null> {
    const row = (await this.pool.query<TodoRow>(`${TODO_SELECT} WHERE t.todo_id = $1`, [todoId])).rows[0];
    return row ? toTodo(row) : null;
  }

  async openCount(): Promise<number> {
    return Number((await this.pool.query<{ count: string }>("SELECT count(*) AS count FROM todos WHERE status = 'open'")).rows[0]?.count ?? 0);
  }

  /** The data of the 待辦 page: the filtered todos, the number of open todos, and the chats that have todos. */
  async page(filter: TodoListFilter = {}): Promise<TodoPage> {
    const [todos, openCount, chats] = await Promise.all([this.list(filter), this.openCount(), this.chats()]);
    return { todos, openCount, chats };
  }

  private async chats(): Promise<TodoPage['chats']> {
    const rows = (await this.pool.query<{ chat_type: TodoChatType; chat_id: string; title: string | null }>(
      `SELECT x.chat_type, x.chat_id, x.title FROM (
         SELECT DISTINCT ON (t.chat_type, t.chat_id) t.chat_type, t.chat_id, t.created_at, ${CONVERSATION_TITLE_SQL} AS title
         FROM todos t LEFT JOIN conversations c ON c.account_id = t.account_id AND c.chat_type = t.chat_type AND c.chat_id = t.chat_id
         ${PEER_CONTACT_JOIN}
         ORDER BY t.chat_type, t.chat_id, t.created_at DESC) x
       ORDER BY x.created_at DESC LIMIT 500`)).rows;
    return rows.map((row) => ({ chatType: row.chat_type, chatId: row.chat_id, chatTitle: row.title }));
  }

  /**
   * Adds one todo for a chat that the app knows. When `sourceMessageId` is given, the message must exist in that chat; its sender is stored.
   * A todo for this message exists already: `created` is false and `todo` is that todo. Throws TodoError (NO_CHAT, NO_MESSAGE).
   */
  async add(input: { chat: TodoChat; text: string; source: Extract<TodoSource, 'agent' | 'admin' | 'rule'>; sourceMessageId?: string | null;
    jobId?: string | null; scheduleId?: string | null }): Promise<{ created: boolean; todo: Todo }> {
    const { chat } = input;
    const known = await this.pool.query('SELECT 1 FROM conversations WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3', [chat.accountId, chat.chatType, chat.chatId]);
    if (known.rowCount === 0) throw new TodoError('NO_CHAT', 'The chat does not exist.');
    let senderId: string | null = null;
    const messageId = input.sourceMessageId ?? null;
    if (messageId !== null) {
      const message = (await this.pool.query<{ sender_id: string | null }>(
        'SELECT sender_id FROM messages WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3 AND message_id = $4',
        [chat.accountId, chat.chatType, chat.chatId, messageId])).rows[0];
      if (!message) throw new TodoError('NO_MESSAGE', 'The message does not exist in this chat.');
      senderId = message.sender_id;
    }
    const id = await insertTodo(this.pool, { accountId: chat.accountId, chatType: chat.chatType, chatId: chat.chatId, sourceMessageId: messageId, senderId,
      source: input.source, text: todoText(input.text), jobId: input.jobId ?? null, scheduleId: input.scheduleId ?? null });
    if (id) return { created: true, todo: (await this.get(id))! };
    const existing = (await this.pool.query<{ todo_id: string }>(
      'SELECT todo_id FROM todos WHERE chat_type = $1 AND chat_id = $2 AND source_message_id = $3', [chat.chatType, chat.chatId, messageId])).rows[0];
    return { created: false, todo: (await this.get(existing!.todo_id))! };
  }

  /** Sets the status. Reopening clears `closed_at`; a change between two closed states sets it again. Throws TodoError (NOT_FOUND). */
  async update(todoId: string, status: TodoStatus): Promise<Todo> {
    const result = await this.pool.query(
      `UPDATE todos SET status = $2::text, updated_at = clock_timestamp(),
         closed_at = CASE WHEN $2::text = 'open' THEN NULL WHEN status = $2::text THEN closed_at ELSE clock_timestamp() END
       WHERE todo_id = $1`, [todoId, status]);
    if (result.rowCount === 0) throw new TodoError('NOT_FOUND', 'The todo does not exist.');
    return (await this.get(todoId))!;
  }

  /** Deletes the todos that were closed longer ago than the retention. Returns how many rows it deleted. */
  async purgeClosed(retentionDays: number = TODO_RETENTION_DAYS): Promise<number> {
    const result = await this.pool.query('DELETE FROM todos WHERE closed_at IS NOT NULL AND closed_at < clock_timestamp() - make_interval(days => $1::int)', [retentionDays]);
    return result.rowCount ?? 0;
  }

  async getAutoCapture(): Promise<boolean> {
    return readTodoAutoCapture(this.pool);
  }

  async setAutoCapture(enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') throw new Error('Todo auto capture must be a boolean');
    await this.pool.query(
      'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [TODO_AUTO_CAPTURE_KEY, JSON.stringify({ enabled })]);
  }
}
