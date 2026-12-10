import { TODO_LIST_MAX, TODO_RETENTION_DAYS, TODO_TEXT_MAX, TodoJudgeSettingsSchema, parseTodoJudgeSettings, type TodoJudgeSettings, type Todo, type TodoChat, type TodoChatType, type TodoListFilter, type TodoPage, type TodoSettableStatus, type TodoSource, type TodoStatus } from '@line-agent/contracts';
import type { Pool, PoolClient } from 'pg';
import { activeAccountRef } from './account-ref.js';
import { CONVERSATION_TITLE_SQL, PEER_CONTACT_JOIN, SENDER_CONTACT_JOIN, SENDER_NAME_SQL } from './name-resolution.js';

type Queryable = Pick<PoolClient, 'query'>;

/** App setting of the automatic capture. Value: {"enabled": boolean}. A missing or malformed row means true. */
export const TODO_AUTO_CAPTURE_KEY = 'todo_auto_capture';

/** PINNED: a pinned todo cannot change to `dismissed` or `archived`. */
export type TodoErrorCode = 'NO_CHAT' | 'NO_MESSAGE' | 'NOT_FOUND' | 'PINNED';
export class TodoError extends Error {
  constructor(public readonly code: TodoErrorCode, message: string) {
    super(message);
    this.name = 'TodoError';
  }
}

interface TodoRow {
  todo_id: string; account_id: string; chat_type: TodoChatType; chat_id: string; source_message_id: string | null; sender_id: string | null;
  source: TodoSource; schedule_id: string | null; job_id: string | null; text: string; status: TodoStatus; judge_reason: string | null;
  created_at: Date; updated_at: Date; closed_at: Date | null; pinned_at: Date | null; chat_title: string | null; sender_name: string | null;
}

/**
 * One todo with the chat title and the sender name from the shared name resolution. The derived table `m` gives the name fragments the
 * columns that they read from a message row (the sender and the chat of the todo).
 */
const TODO_FROM = `FROM todos t
  JOIN line_accounts la ON la.account_id = t.account_id
  CROSS JOIN LATERAL (SELECT t.account_id AS account_id, t.chat_type AS chat_type, t.chat_id AS chat_id, t.sender_id AS sender_id) m
  LEFT JOIN conversations c ON c.account_id = t.account_id AND c.chat_type = t.chat_type AND c.chat_id = t.chat_id
  LEFT JOIN conversation_members cm ON cm.account_id = t.account_id AND cm.chat_type = t.chat_type AND cm.chat_id = t.chat_id AND cm.member_id = t.sender_id
  ${SENDER_CONTACT_JOIN}
  ${PEER_CONTACT_JOIN}`;
const TODO_SELECT = `SELECT t.todo_id, t.account_id, t.chat_type, t.chat_id, t.source_message_id, t.sender_id, t.source, t.schedule_id, t.job_id,
    t.text, t.status, t.judge_reason, t.created_at, t.updated_at, t.closed_at, t.pinned_at, ${CONVERSATION_TITLE_SQL} AS chat_title, ${SENDER_NAME_SQL} AS sender_name
  ${TODO_FROM}`;

function toTodo(row: TodoRow): Todo {
  return {
    todoId: row.todo_id, accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id, chatTitle: row.chat_title,
    sourceMessageId: row.source_message_id, senderId: row.sender_id, senderName: row.sender_name, source: row.source,
    scheduleId: row.schedule_id, jobId: row.job_id, text: row.text, status: row.status, judgeReason: row.judge_reason,
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), closedAt: row.closed_at ? row.closed_at.toISOString() : null,
    pinnedAt: row.pinned_at ? row.pinned_at.toISOString() : null,
  };
}

/** One message of a todo group: the todo that holds the group and each todo that merged into it. */
interface GroupMessage { groupId: string; todoId: string; sourceMessageId: string | null; senderId: string | null; senderName: string | null; text: string; occurredAt: Date }

/** What the merge judge reads: the messages of the newest open todo group of the same sender, and the new candidate message. */
export interface TodoMergeContext { existingTodoId: string; existing: TodoJudgeMessage[]; candidate: TodoJudgeMessage }

/** The sources that the merge step handles. */
const MERGE_SOURCES = ['mention', 'reply', 'keyword'];
/** A candidate merges only into a todo that is not older than this. */
const MERGE_WINDOW_HOURS = 24;

/** At most TODO_TEXT_MAX characters (code points, like the database check). A text without characters gets a label of the message kind. */
export function todoText(text: string | null | undefined, kind?: string | null): string {
  const trimmed = (text ?? '').trim();
  if (trimmed === '') return kind && kind !== 'text' ? `[${kind}]` : '[...]';
  return Array.from(trimmed).slice(0, TODO_TEXT_MAX).join('');
}

export interface InsertTodoInput {
  accountId: string; chatType: TodoChatType; chatId: string; sourceMessageId: string | null; senderId: string | null;
  source: TodoSource; text: string; scheduleId?: string | null; jobId?: string | null;
  /** The status of the new todo. Default `open`. The automatic capture uses `pending` (the judge decides later). */
  status?: 'open' | 'pending';
}

/** Inserts one todo. A todo for the same message exists already: nothing is written. Returns the id of the new todo, or null. */
export async function insertTodo(client: Queryable, input: InsertTodoInput): Promise<string | null> {
  const result = await client.query<{ todo_id: string }>(
    `INSERT INTO todos (account_id, chat_type, chat_id, source_message_id, sender_id, source, schedule_id, job_id, text, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (chat_type, chat_id, source_message_id) WHERE source_message_id IS NOT NULL DO NOTHING
     RETURNING todo_id`,
    [input.accountId, input.chatType, input.chatId, input.sourceMessageId, input.senderId, input.source, input.scheduleId ?? null, input.jobId ?? null, input.text, input.status ?? 'open']);
  return result.rows[0]?.todo_id ?? null;
}

/** A missing or malformed row means true. */
export async function readTodoAutoCapture(client: Queryable): Promise<boolean> {
  const row = (await client.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [TODO_AUTO_CAPTURE_KEY])).rows[0];
  const value = row?.value;
  return !(typeof value === 'object' && value !== null && (value as { enabled?: unknown }).enabled === false);
}

/** App setting of the capture sources and the judge settings. Value: a TodoJudgeSettings object. A missing or malformed row means the defaults. */
export const TODO_JUDGE_SETTINGS_KEY = 'todo_judge_settings';

export async function readTodoJudgeSettings(client: Queryable): Promise<TodoJudgeSettings> {
  const row = (await client.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [TODO_JUDGE_SETTINGS_KEY])).rows[0];
  return parseTodoJudgeSettings(row?.value);
}

/** A `pending` todo that waits for the judge. */
export interface PendingTodo { todoId: string; accountId: string; chatType: TodoChatType; chatId: string; sourceMessageId: string | null }
export interface TodoJudgeMessage { senderId: string | null; senderName: string | null; text: string; occurredAt: Date }
export interface TodoJudgeContext { candidate: TodoJudgeMessage; quoted: TodoJudgeMessage | null; before: TodoJudgeMessage[] }

/** The message that an ingress path stored. */
export interface TodoCaptureSource { accountId: string; chatType: string; chatId: string; messageId: string }

/**
 * Automatic capture (docs/design/group-todos.md section 2). Called inside a fresh, authorized ingress transaction after the message row
 * is stored. A live message of a group or room becomes a candidate (`pending`, decided later by the judge outside this transaction) when it
 * mentions the Primary Admin or replies to a message of the Primary Admin. '@all' is no trigger. The messages of the Primary Admin and of
 * the Agent account never become todos. Returns 1 when a candidate was written.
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
     JOIN LATERAL (SELECT ad.user_id FROM account_administrators ad
       WHERE ad.agent_role = 'AGENT' AND ad.role = 'PRIMARY_ADMIN' LIMIT 1) admin ON true
     WHERE m.account_id = $1 AND m.chat_type = $2 AND m.chat_id = $3 AND m.message_id = $4
       AND COALESCE(m.content->>'type', '') <> 'unsent' AND NOT (m.raw ? 'sourceDeleted')
     FOR KEY SHARE OF m`,
    [source.accountId, source.chatType, source.chatId, source.messageId])).rows[0];
  if (!message || !message.sender) return 0;
  if (message.sender === message.admin_mid || message.sender === message.agent_mid || message.sender === message.own_mid) return 0;
  const mentionIds = Array.isArray(message.mention_ids) ? message.mention_ids.filter((id): id is string => typeof id === 'string') : [];
  // The first enabled condition that is true gives the source: mention, then reply, then keyword.
  const settings = await readTodoJudgeSettings(client);
  const folded = message.text.normalize('NFC').toLowerCase();
  const kind: TodoSource | null = settings.captureMention && mentionIds.includes(message.admin_mid) ? 'mention'
    : settings.captureReply && message.replies_to_admin ? 'reply'
      : settings.keywords.some((keyword) => folded.includes(keyword.normalize('NFC').toLowerCase())) ? 'keyword' : null;
  if (!kind) return 0;
  const id = await insertTodo(client, { accountId: source.accountId, chatType: source.chatType, chatId: source.chatId, sourceMessageId: source.messageId,
    senderId: message.sender, source: kind, text: todoText(message.text, message.kind), status: 'pending' });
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
  if (input.chatType !== 'group' && input.chatType !== 'room' && input.chatType !== 'community') return Promise.resolve(0);
  const chatType = input.chatType;
  return underSavepoint(client, async () => (await insertTodo(client, { accountId: input.accountId, chatType, chatId: input.chatId, sourceMessageId: input.messageId,
    senderId: input.senderId, source: 'rule', text: todoText(input.text, input.kind), scheduleId: input.scheduleId })) ? 1 : 0);
}

export class TodoRepository {
  constructor(private readonly pool: Pool) {}

  /**
   * The todos that match the filter: the pinned todos first (newest pin first), then the others newest first (at most TODO_LIST_MAX).
   * A pinned todo matches `since` even when it is older. `accountIds` limits the todos to those accounts.
   * `pending` is never listed. `skipped` is listed only when the filter asks for it (as `skipped` or as `history`, which is done, dismissed,
   * archived and skipped together).
   */
  async list(filter: TodoListFilter = {}, accountIds?: readonly string[]): Promise<Todo[]> {
    const values: unknown[] = [];
    const where: string[] = [];
    if (filter.status === 'history') where.push("t.status IN ('done', 'dismissed', 'archived', 'skipped')");
    else if (filter.status) { values.push(filter.status); where.push(`t.status = $${values.length}`); }
    else where.push("t.status IN ('open', 'done', 'dismissed', 'archived')");
    if (filter.since) { values.push(filter.since); where.push(`(t.created_at >= $${values.length}::timestamptz OR t.pinned_at IS NOT NULL)`); }
    if (filter.chat) { values.push(filter.chat.chatType, filter.chat.chatId); where.push(`t.chat_type = $${values.length - 1} AND t.chat_id = $${values.length}`); }
    if (filter.sender) { values.push(filter.sender); where.push(`t.sender_id = $${values.length}`); }
    if (accountIds) {
      // A todo keeps the account id of its LINE archive rows (that can be a former Agent account). It matches an account through the
      // account reference: the reference of its stored id must be a reference that a listed account may use now. A `role:AGENT` todo
      // matches only when a listed account holds the AGENT role now.
      const refs = (await Promise.all(accountIds.map((id) => activeAccountRef(this.pool, id)))).filter((ref): ref is string => ref !== null);
      values.push(refs);
      where.push(`linejs_account_ref(t.account_id) = ANY($${values.length}::text[])`);
    }
    values.push(TODO_LIST_MAX);
    const rows = (await this.pool.query<TodoRow>(
      `${TODO_SELECT} ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY t.pinned_at DESC NULLS LAST, t.created_at DESC, t.todo_id DESC LIMIT $${values.length}`, values)).rows;
    return this.withMerged(rows.map(toTodo));
  }

  async get(todoId: string): Promise<Todo | null> {
    const row = (await this.pool.query<TodoRow>(`${TODO_SELECT} WHERE t.todo_id = $1`, [todoId])).rows[0];
    return row ? (await this.withMerged([toTodo(row)]))[0]! : null;
  }

  /**
   * The messages of each group: the todo of the group first or by time with the todos that merged into it. The message text comes from the
   * message row (the text of the group todo is the summary); a todo without a message row keeps its own text.
   */
  private async groupMessages(groupIds: readonly string[]): Promise<Map<string, GroupMessage[]>> {
    const result = new Map<string, GroupMessage[]>();
    if (groupIds.length === 0) return result;
    const rows = (await this.pool.query<{ group_id: string; todo_id: string; source_message_id: string | null; sender_id: string | null; sender_name: string | null;
      todo_text: string; created_at: Date; message_text: string | null; message_kind: string | null; occurred_at: Date | null }>(
      `SELECT COALESCE(t.merged_into, t.todo_id) AS group_id, t.todo_id, t.source_message_id, t.sender_id, ${SENDER_NAME_SQL} AS sender_name,
         t.text AS todo_text, t.created_at, msg.text_content AS message_text, msg.kind AS message_kind, msg.occurred_at
       ${TODO_FROM}
       LEFT JOIN messages msg ON msg.account_id = t.account_id AND msg.chat_type = t.chat_type AND msg.chat_id = t.chat_id AND msg.message_id = t.source_message_id
       WHERE t.todo_id = ANY($1::uuid[]) OR t.merged_into = ANY($1::uuid[])
       ORDER BY COALESCE(msg.occurred_at, t.created_at), t.created_at, t.todo_id`, [[...groupIds]])).rows;
    for (const row of rows) {
      const list = result.get(row.group_id) ?? [];
      list.push({ groupId: row.group_id, todoId: row.todo_id, sourceMessageId: row.source_message_id, senderId: row.sender_id, senderName: row.sender_name,
        text: row.occurred_at ? todoText(row.message_text, row.message_kind) : row.todo_text, occurredAt: row.occurred_at ?? row.created_at });
      result.set(row.group_id, list);
    }
    return result;
  }

  /** Adds `merged` (all messages of the group, oldest first) to each todo that other todos merged into. */
  private async withMerged(todos: Todo[]): Promise<Todo[]> {
    const candidates = todos.filter((todo) => todo.status !== 'merged').map((todo) => todo.todoId);
    if (candidates.length === 0) return todos;
    const hasMerged = new Set((await this.pool.query<{ merged_into: string }>(
      'SELECT DISTINCT merged_into FROM todos WHERE merged_into = ANY($1::uuid[])', [candidates])).rows.map((row) => row.merged_into));
    if (hasMerged.size === 0) return todos;
    const messages = await this.groupMessages([...hasMerged]);
    return todos.map((todo) => hasMerged.has(todo.todoId)
      ? { ...todo, merged: (messages.get(todo.todoId) ?? []).map((message) => ({ todoId: message.todoId, sourceMessageId: message.sourceMessageId,
        senderName: message.senderName, createdAt: message.occurredAt.toISOString(), text: message.text })) }
      : todo);
  }

  async openCount(): Promise<number> {
    return Number((await this.pool.query<{ count: string }>("SELECT count(*) AS count FROM todos WHERE status = 'open'")).rows[0]?.count ?? 0);
  }

  /** The data of the 待辦 page: the filtered todos, the number of open todos, and the chats that have todos. */
  async page(filter: TodoListFilter = {}): Promise<TodoPage> {
    const [todos, openCount, chats, senders] = await Promise.all([this.list(filter), this.openCount(), this.chats(), this.senders(filter.chat)]);
    return { todos, openCount, chats, senders };
  }

  /** The senders of the listed todos of one chat, most recent first. Without a chat: none. */
  private async senders(chat: TodoListFilter['chat']): Promise<TodoPage['senders']> {
    if (!chat) return [];
    const rows = (await this.pool.query<{ sender_id: string; sender_name: string | null }>(
      `SELECT x.sender_id, x.sender_name FROM (
         SELECT DISTINCT ON (t.sender_id) t.sender_id, t.created_at, ${SENDER_NAME_SQL} AS sender_name
         ${TODO_FROM}
         WHERE t.status NOT IN ('pending', 'merged') AND t.sender_id IS NOT NULL AND t.chat_type = $1 AND t.chat_id = $2
         ORDER BY t.sender_id, t.created_at DESC) x
       ORDER BY x.created_at DESC LIMIT 500`, [chat.chatType, chat.chatId])).rows;
    return rows.map((row) => ({ senderId: row.sender_id, senderName: row.sender_name }));
  }

  private async chats(): Promise<TodoPage['chats']> {
    const rows = (await this.pool.query<{ chat_type: TodoChatType; chat_id: string; title: string | null }>(
      `SELECT x.chat_type, x.chat_id, x.title FROM (
         SELECT DISTINCT ON (t.chat_type, t.chat_id) t.chat_type, t.chat_id, t.created_at, ${CONVERSATION_TITLE_SQL} AS title
         FROM todos t LEFT JOIN conversations c ON c.account_id = t.account_id AND c.chat_type = t.chat_type AND c.chat_id = t.chat_id
         ${PEER_CONTACT_JOIN}
         WHERE t.status NOT IN ('pending', 'merged')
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
    let senderId: string | null = null;
    const messageId = input.sourceMessageId ?? null;
    // The chat check, the message read and the todo INSERT are one transaction. FOR KEY SHARE is the lock that a foreign key check takes.
    // An import purge locks the chat row (conversation stage) or the message row (message stage) with FOR UPDATE, so it waits for this
    // transaction, and this transaction waits for a purge that holds the row. The lock order is chat, then message.
    const client = await this.pool.connect();
    let id: string | null;
    try {
      await client.query('BEGIN');
      const known = await client.query('SELECT 1 FROM conversations WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3 FOR KEY SHARE',
        [chat.accountId, chat.chatType, chat.chatId]);
      if (known.rowCount === 0) throw new TodoError('NO_CHAT', 'The chat does not exist.');
      if (messageId !== null) {
        const message = (await client.query<{ sender_id: string | null }>(
          'SELECT sender_id FROM messages WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3 AND message_id = $4 FOR KEY SHARE',
          [chat.accountId, chat.chatType, chat.chatId, messageId])).rows[0];
        if (!message) throw new TodoError('NO_MESSAGE', 'The message does not exist in this chat.');
        senderId = message.sender_id;
      }
      id = await insertTodo(client, { accountId: chat.accountId, chatType: chat.chatType, chatId: chat.chatId, sourceMessageId: messageId, senderId,
        source: input.source, text: todoText(input.text), jobId: input.jobId ?? null, scheduleId: input.scheduleId ?? null });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
    if (id) return { created: true, todo: (await this.get(id))! };
    const existing = (await this.pool.query<{ todo_id: string }>(
      'SELECT COALESCE(merged_into, todo_id) AS todo_id FROM todos WHERE chat_type = $1 AND chat_id = $2 AND source_message_id = $3', [chat.chatType, chat.chatId, messageId])).rows[0];
    return { created: false, todo: (await this.get(existing!.todo_id))! };
  }

  /**
   * Sets the status (`done`, `dismissed` and `archived` close the todo). Reopening clears `closed_at`; a change between two closed states sets it again. A `pending` todo does not change
   * (the judge owns it), a `merged` todo does not change (it follows its group) and a `skipped` todo can only move to `open`.
   * A pinned todo cannot change to `dismissed` or `archived`. A change to `done` clears the pin.
   * Throws TodoError (NOT_FOUND, PINNED).
   */
  async update(todoId: string, status: TodoSettableStatus): Promise<Todo> {
    const result = await this.pool.query(
      `UPDATE todos SET status = $2::text, updated_at = clock_timestamp(),
         closed_at = CASE WHEN $2::text = 'open' THEN NULL WHEN status = $2::text THEN closed_at ELSE clock_timestamp() END,
         pinned_at = CASE WHEN $2::text = 'open' THEN pinned_at ELSE NULL END
       WHERE todo_id = $1 AND status NOT IN ('pending', 'merged') AND (status <> 'skipped' OR $2::text = 'open')
         AND (pinned_at IS NULL OR $2::text NOT IN ('dismissed', 'archived'))`, [todoId, status]);
    if (result.rowCount === 0) {
      const pinned = await this.pool.query('SELECT 1 FROM todos WHERE todo_id = $1 AND pinned_at IS NOT NULL', [todoId]);
      if (pinned.rowCount && pinned.rowCount > 0) throw new TodoError('PINNED', 'The todo is pinned. Remove the pin first, or set the status to done.');
      throw new TodoError('NOT_FOUND', 'The todo does not exist or cannot change to this status.');
    }
    return (await this.get(todoId))!;
  }

  /** Pins or unpins an open todo. Pinning a todo that is pinned already keeps the first pin time. Throws TodoError (NOT_FOUND) when the todo is not open. */
  async setPinned(todoId: string, pinned: boolean): Promise<Todo> {
    const result = await this.pool.query(
      `UPDATE todos SET pinned_at = CASE WHEN $2::boolean THEN COALESCE(pinned_at, clock_timestamp()) ELSE NULL END
       WHERE todo_id = $1 AND status = 'open'`, [todoId, pinned]);
    if (result.rowCount === 0) throw new TodoError('NOT_FOUND', 'The todo does not exist or is not open.');
    return (await this.get(todoId))!;
  }

  /**
   * Deletes the done and dismissed todos that were closed longer ago than the retention, and the skipped todos that are older than the
   * retention. An archived todo and a pinned todo are never deleted. Returns how many rows it deleted.
   */
  async purgeClosed(retentionDays: number = TODO_RETENTION_DAYS): Promise<number> {
    const result = await this.pool.query(
      `DELETE FROM todos WHERE pinned_at IS NULL
         AND ((status IN ('done', 'dismissed') AND closed_at < clock_timestamp() - make_interval(days => $1::int))
           OR (status = 'skipped' AND created_at < clock_timestamp() - make_interval(days => $1::int)))`, [retentionDays]);
    return result.rowCount ?? 0;
  }

  /** The oldest `pending` todo that is not in `exclude`, or null. */
  async nextPending(exclude: readonly string[] = []): Promise<PendingTodo | null> {
    const row = (await this.pool.query<{ todo_id: string; account_id: string; chat_type: TodoChatType; chat_id: string; source_message_id: string | null }>(
      `SELECT todo_id, account_id, chat_type, chat_id, source_message_id FROM todos
       WHERE status = 'pending' AND NOT (todo_id = ANY($1::uuid[])) ORDER BY created_at, todo_id LIMIT 1`, [[...exclude]])).rows[0];
    return row ? { todoId: row.todo_id, accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id, sourceMessageId: row.source_message_id } : null;
  }

  /**
   * What the judge reads for one pending todo: the candidate message, the Primary Admin message that it replies to, and the 10 messages
   * before it in the same chat (oldest first). Null when the candidate message is gone.
   */
  async judgeContext(todo: PendingTodo): Promise<TodoJudgeContext | null> {
    if (todo.sourceMessageId === null) return null;
    const { accountId, chatType, chatId, sourceMessageId } = todo;
    const select = async (where: string, values: unknown[], tail: string): Promise<Array<TodoJudgeMessage & { messageId: string; replyTo: string | null }>> =>
      (await this.pool.query<{ message_id: string; reply_to: string | null; sender_id: string | null; sender_name: string | null; text: string; kind: string; occurred_at: Date }>(
        `SELECT m.message_id, m.reply_to_message_id AS reply_to, m.sender_id, ${SENDER_NAME_SQL} AS sender_name, COALESCE(m.text_content, '') AS text, m.kind, m.occurred_at
         FROM messages m
         JOIN line_accounts la ON la.account_id = m.account_id
         LEFT JOIN conversations c ON c.account_id = m.account_id AND c.chat_type = m.chat_type AND c.chat_id = m.chat_id
         LEFT JOIN conversation_members cm ON cm.account_id = m.account_id AND cm.chat_type = m.chat_type AND cm.chat_id = m.chat_id AND cm.member_id = m.sender_id
         ${SENDER_CONTACT_JOIN}
         ${PEER_CONTACT_JOIN}
         WHERE m.account_id = $1 AND m.chat_type = $2 AND m.chat_id = $3 AND ${where}
           AND COALESCE(m.content->>'type', '') <> 'unsent' AND NOT (m.raw ? 'sourceDeleted') ${tail}`, [accountId, chatType, chatId, ...values])).rows.map((row) => ({
        messageId: row.message_id, replyTo: row.reply_to, senderId: row.sender_id, senderName: row.sender_name,
        text: todoText(row.text, row.kind), occurredAt: row.occurred_at }));
    const candidate = (await select('m.message_id = $4', [sourceMessageId], 'LIMIT 1'))[0];
    if (!candidate) return null;
    const quoted = candidate.replyTo ? (await select('m.message_id = $4', [candidate.replyTo], 'LIMIT 1'))[0] ?? null : null;
    const before = await select('(m.occurred_at, m.message_id) < (SELECT occurred_at, message_id FROM messages WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3 AND message_id = $4)',
      [sourceMessageId], 'ORDER BY m.occurred_at DESC, m.message_id DESC LIMIT 10');
    const strip = ({ messageId: _id, replyTo: _reply, ...message }: TodoJudgeMessage & { messageId: string; replyTo: string | null }): TodoJudgeMessage => message;
    return { candidate: strip(candidate), quoted: quoted ? strip(quoted) : null, before: before.reverse().map(strip) };
  }

  /** The judge decided a `pending` todo: `open` when it is a todo, else `skipped`. Returns false when the todo is not pending any more. */
  async settleJudged(todoId: string, isTodo: boolean, reason: string | null): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE todos SET status = CASE WHEN $2::boolean THEN 'open' ELSE 'skipped' END, judge_reason = $3::text, updated_at = clock_timestamp()
       WHERE todo_id = $1 AND status = 'pending'`, [todoId, isTodo, reason === null ? null : Array.from(reason).slice(0, 300).join('')]);
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * What the merge judge reads for one todo that just became `open`: the messages of the newest open todo group of the same chat and the same
   * sender (source mention or reply, created in the last 24 hours), and the message of this todo. Null when the todo is not an open
   * mention or reply todo with a sender, or when no such group exists.
   */
  async mergeContext(todoId: string): Promise<TodoMergeContext | null> {
    const candidate = (await this.pool.query<{ chat_type: TodoChatType; chat_id: string; sender_id: string | null }>(
      "SELECT chat_type, chat_id, sender_id FROM todos WHERE todo_id = $1 AND status = 'open' AND source = ANY($2::text[])", [todoId, MERGE_SOURCES])).rows[0];
    if (!candidate || candidate.sender_id === null) return null;
    const existing = (await this.pool.query<{ todo_id: string }>(
      `SELECT todo_id FROM todos
       WHERE status = 'open' AND source = ANY($2::text[]) AND chat_type = $3 AND chat_id = $4 AND sender_id = $5 AND todo_id <> $1
         AND created_at >= clock_timestamp() - make_interval(hours => $6::int)
       ORDER BY created_at DESC, todo_id DESC LIMIT 1`,
      [todoId, MERGE_SOURCES, candidate.chat_type, candidate.chat_id, candidate.sender_id, MERGE_WINDOW_HOURS])).rows[0];
    if (!existing) return null;
    const messages = await this.groupMessages([existing.todo_id, todoId]);
    const own = messages.get(todoId)?.[0];
    const group = messages.get(existing.todo_id);
    if (!own || !group || group.length === 0) return null;
    const toJudge = ({ senderId, senderName, text, occurredAt }: GroupMessage): TodoJudgeMessage => ({ senderId, senderName, text, occurredAt });
    return { existingTodoId: existing.todo_id, existing: group.map(toJudge), candidate: toJudge(own) };
  }

  /**
   * Merges `candidateId` into `existingId` in one transaction: the candidate becomes `merged`, the group todo gets the summary as its text
   * (at most TODO_TEXT_MAX characters) and a new `updated_at`. Both rows are locked first; nothing changes unless both are still `open`
   * (the group could have been closed in the meantime). Returns true when the todos merged.
   */
  async mergeTodo(candidateId: string, existingId: string, summary: string): Promise<boolean> {
    if (candidateId === existingId) return false;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const locked = (await client.query<{ todo_id: string; status: TodoStatus }>(
        'SELECT todo_id, status FROM todos WHERE todo_id = ANY($1::uuid[]) ORDER BY todo_id FOR UPDATE', [[candidateId, existingId]])).rows;
      if (locked.length !== 2 || locked.some((row) => row.status !== 'open')) { await client.query('ROLLBACK'); return false; }
      await client.query("UPDATE todos SET status = 'merged', merged_into = $2, pinned_at = NULL, updated_at = clock_timestamp() WHERE todo_id = $1", [candidateId, existingId]);
      await client.query('UPDATE todos SET text = $2, updated_at = clock_timestamp() WHERE todo_id = $1', [existingId, todoText(summary)]);
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async getAutoCapture(): Promise<boolean> {
    return readTodoAutoCapture(this.pool);
  }

  async getJudgeSettings(): Promise<TodoJudgeSettings> {
    return readTodoJudgeSettings(this.pool);
  }

  /** Validates the settings with the contract schema (the renderer text is never trusted), stores them and returns the stored value. */
  async setJudgeSettings(settings: unknown): Promise<TodoJudgeSettings> {
    const valid = TodoJudgeSettingsSchema.parse(settings);
    await this.pool.query(
      'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [TODO_JUDGE_SETTINGS_KEY, JSON.stringify(valid)]);
    return valid;
  }

  async setAutoCapture(enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') throw new Error('Todo auto capture must be a boolean');
    await this.pool.query(
      'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [TODO_AUTO_CAPTURE_KEY, JSON.stringify({ enabled })]);
  }
}
