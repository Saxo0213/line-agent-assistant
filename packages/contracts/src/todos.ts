import { z } from 'zod';

/**
 * Group todo list (docs/design/group-todos.md): messages of a group or room that need the Primary Admin.
 * A todo is local data. It never causes LINE traffic.
 * The tool names are internal-only (never part of McpToolNameSchema). The external endpoint offers todo_list only (read only).
 */
export const TODO_LIST_TOOL_NAME = 'todo_list' as const;
export const TODO_ADD_TOOL_NAME = 'todo_add' as const;
export const TODO_UPDATE_TOOL_NAME = 'todo_update' as const;
export const TODO_TOOL_NAMES = [TODO_LIST_TOOL_NAME, TODO_ADD_TOOL_NAME, TODO_UPDATE_TOOL_NAME] as const;
export type TodoToolName = (typeof TODO_TOOL_NAMES)[number];
export const isTodoToolName = (name: string): name is TodoToolName => (TODO_TOOL_NAMES as readonly string[]).includes(name);

/** Text limit of one todo, in characters. */
export const TODO_TEXT_MAX = 500;
/** A todo that was closed (done or dismissed) longer ago than this is deleted. An archived todo and a pinned todo are never deleted. */
export const TODO_RETENTION_DAYS = 90;
/** Most todos that one list call returns. */
export const TODO_LIST_MAX = 200;

/** A todo belongs to a group, a room or a community. A direct chat never has todos. */
export const TodoChatTypeSchema = z.enum(['group', 'room', 'community']);
export type TodoChatType = z.infer<typeof TodoChatTypeSchema>;
/**
 * pending: an automatic capture that the judge has not decided yet (never listed, never counted).
 * skipped: the judge said that the message is not a todo.
 * merged: the todo asks for the same matter as another todo (`merged_into`); it is never listed and never counted.
 * dismissed: no work is needed. archived: no more work, kept for reference (never purged).
 */
export const TodoStatusSchema = z.enum(['pending', 'open', 'skipped', 'merged', 'done', 'dismissed', 'archived']);
export type TodoStatus = z.infer<typeof TodoStatusSchema>;
/** The statuses that a list call can ask for. `pending` is never listed. */
export const TodoListStatusSchema = z.enum(['open', 'skipped', 'done', 'dismissed', 'archived']);
/** A list call can also ask for `history`: done, dismissed, archived and skipped together. */
export const TodoListStatusFilterSchema = z.union([TodoListStatusSchema, z.literal('history')]);
/** The statuses that a caller can set. Only the judge sets `pending` and `skipped`; a `skipped` todo can only move to `open`. */
export const TodoSettableStatusSchema = z.enum(['open', 'done', 'dismissed', 'archived']);
export type TodoSettableStatus = z.infer<typeof TodoSettableStatusSchema>;
/** mention: the message mentions the Primary Admin. reply: the message replies to a message of the Primary Admin. keyword: the text has a keyword of the user list. */
export const TodoSourceSchema = z.enum(['mention', 'reply', 'keyword', 'rule', 'agent', 'admin']);
export type TodoSource = z.infer<typeof TodoSourceSchema>;

// ---- Settings of the todo capture and the todo judge (global; a change applies only to new candidates) ----

/** Most keywords in the list, and the length of one keyword in characters (code points). */
export const TODO_KEYWORD_COUNT_MAX = 20;
export const TODO_KEYWORD_LENGTH_MAX = 20;
/** Length limit of one criteria text, in characters (code points). */
export const TODO_CRITERIA_LENGTH_MAX = 500;
/** The default criteria texts: the judge uses them until the user changes them. */
export const TODO_CRITERIA_TODO_DEFAULT = '請求、向他提問、交辦任務、約定或安排時間、需要他做決定、回報問題。';
export const TODO_CRITERIA_NOT_TODO_DEFAULT = '玩笑、閒聊、問候、道謝、附和、貼圖、不需行動的陳述。';

/** lenient: Jev threshold 0.3 and "when in doubt, a todo". normal: 0.5. strict: 0.7 and "when in doubt, not a todo". */
export const TodoJudgeStrictnessSchema = z.enum(['lenient', 'normal', 'strict']);
export type TodoJudgeStrictness = z.infer<typeof TodoJudgeStrictnessSchema>;
export const TODO_JUDGE_THRESHOLDS: Record<TodoJudgeStrictness, number> = { lenient: 0.3, normal: 0.5, strict: 0.7 };

const codePoints = (value: string): number => Array.from(value).length;
const TodoKeywordSchema = z.string().trim().refine((value) => codePoints(value) >= 1 && codePoints(value) <= TODO_KEYWORD_LENGTH_MAX, 'Keyword must have 1 to 20 characters.');
const TodoCriteriaSchema = z.string().trim().refine((value) => codePoints(value) >= 1 && codePoints(value) <= TODO_CRITERIA_LENGTH_MAX, 'Criteria text must have 1 to 500 characters.');

/** The same text twice (NFC, no case) is one keyword. */
const keywordKey = (value: string): string => value.normalize('NFC').toLowerCase();

export const TodoJudgeSettingsSchema = z.strictObject({
  /** Condition 1: a structured mention of the Primary Admin. */
  captureMention: z.boolean(),
  /** Condition 2: a quote of a message of the Primary Admin. */
  captureReply: z.boolean(),
  /** Condition 3: the text has one of these keywords. Empty list: the condition is off. */
  keywords: z.array(TodoKeywordSchema).max(TODO_KEYWORD_COUNT_MAX)
    .refine((list) => new Set(list.map(keywordKey)).size === list.length, 'Keywords must be different.'),
  criteriaTodo: TodoCriteriaSchema,
  criteriaNotTodo: TodoCriteriaSchema,
  strictness: TodoJudgeStrictnessSchema,
});
export type TodoJudgeSettings = z.infer<typeof TodoJudgeSettingsSchema>;

export const DEFAULT_TODO_JUDGE_SETTINGS: TodoJudgeSettings = {
  captureMention: true, captureReply: true, keywords: [],
  criteriaTodo: TODO_CRITERIA_TODO_DEFAULT, criteriaNotTodo: TODO_CRITERIA_NOT_TODO_DEFAULT, strictness: 'normal',
};

/** The settings from a stored value. A missing or malformed value gives the defaults. */
export function parseTodoJudgeSettings(value: unknown): TodoJudgeSettings {
  const parsed = TodoJudgeSettingsSchema.safeParse(value);
  return parsed.success ? parsed.data : { ...DEFAULT_TODO_JUDGE_SETTINGS };
}

const TodoTextSchema = z.string().trim().min(1).max(TODO_TEXT_MAX);
const MessageIdSchema = z.string().trim().min(1).max(256);

export const TodoChatSchema = z.strictObject({
  accountId: z.string().trim().min(1).max(256),
  chatType: TodoChatTypeSchema,
  chatId: z.string().trim().min(1).max(256),
});
export type TodoChat = z.infer<typeof TodoChatSchema>;

/** A group has the same id on the Agent account and on the Primary Admin account, so a filter names the chat without the account. */
export const TodoChatRefSchema = z.strictObject({ chatType: TodoChatTypeSchema, chatId: z.string().trim().min(1).max(256) });
export type TodoChatRef = z.infer<typeof TodoChatRefSchema>;

/** One message of a merged todo (the todo of the first message and each todo that merged into it), oldest first. */
export const TodoMergedMessageSchema = z.strictObject({
  todoId: z.uuid(),
  sourceMessageId: z.string().nullable(),
  senderName: z.string().nullable(),
  /** The time of the source message; the creation time of the todo when the message is gone. */
  createdAt: z.iso.datetime({ offset: true }),
  text: z.string().max(TODO_TEXT_MAX),
});
export type TodoMergedMessage = z.infer<typeof TodoMergedMessageSchema>;

export const TodoSchema = z.strictObject({
  todoId: z.uuid(),
  accountId: z.string(),
  chatType: TodoChatTypeSchema,
  chatId: z.string(),
  chatTitle: z.string().nullable(),
  sourceMessageId: z.string().nullable(),
  senderId: z.string().nullable(),
  senderName: z.string().nullable(),
  source: TodoSourceSchema,
  scheduleId: z.string().nullable(),
  jobId: z.string().nullable(),
  text: z.string().max(TODO_TEXT_MAX),
  status: TodoStatusSchema,
  /** The reason of the judge (at most 300 characters); null when the todo did not pass the judge. */
  judgeReason: z.string().max(300).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
  closedAt: z.iso.datetime({ offset: true }).nullable(),
  /** The time of the pin; null when the todo is not pinned. Only an open todo is pinned. */
  pinnedAt: z.iso.datetime({ offset: true }).nullable(),
  /** Only on a todo that other todos merged into: all its messages (its own first), oldest first. */
  merged: z.array(TodoMergedMessageSchema).optional(),
});
export type Todo = z.infer<typeof TodoSchema>;

/** Filter of a list call. `since` keeps the todos that were created at or after that time. */
export const TodoListFilterSchema = z.strictObject({
  status: TodoListStatusFilterSchema.optional(),
  since: z.iso.datetime({ offset: true }).optional(),
  chat: TodoChatRefSchema.optional(),
  /** The MID of the sender of the todo. */
  sender: z.string().trim().min(1).max(256).optional(),
});
export type TodoListFilter = z.infer<typeof TodoListFilterSchema>;

// ---- Tool input and output ----

export const TodoListInputSchema = TodoListFilterSchema;
export type TodoListInput = z.infer<typeof TodoListInputSchema>;
/** `chat` is absent for a chat job (its own chat) and for a schedule job (the source chat of its rule). */
export const TodoAddInputSchema = z.strictObject({
  chat: TodoChatSchema.optional(),
  text: TodoTextSchema,
  sourceMessageId: MessageIdSchema.optional(),
});
export type TodoAddInput = z.infer<typeof TodoAddInputSchema>;
export const TodoUpdateInputSchema = z.strictObject({ todoId: z.uuid(), status: TodoSettableStatusSchema });
export type TodoUpdateInput = z.infer<typeof TodoUpdateInputSchema>;

export const TodoListOutputSchema = z.strictObject({
  toolName: z.literal(TODO_LIST_TOOL_NAME),
  todos: z.array(TodoSchema).max(TODO_LIST_MAX),
});
export type TodoListOutput = z.infer<typeof TodoListOutputSchema>;
/** `created: false` means that a todo for this message already exists (the result holds that todo). */
export const TodoAddOutputSchema = z.strictObject({ toolName: z.literal(TODO_ADD_TOOL_NAME), created: z.boolean(), todo: TodoSchema });
export type TodoAddOutput = z.infer<typeof TodoAddOutputSchema>;
export const TodoUpdateOutputSchema = z.strictObject({ toolName: z.literal(TODO_UPDATE_TOOL_NAME), todo: TodoSchema });
export type TodoUpdateOutput = z.infer<typeof TodoUpdateOutputSchema>;

// ---- IPC types of the 待辦 page of the desktop app ----

export const TodoAddFromAdminInputSchema = z.strictObject({ chat: TodoChatSchema, text: TodoTextSchema });
export type TodoAddFromAdminInput = z.infer<typeof TodoAddFromAdminInputSchema>;

/** What the page shows: the todos that match the filter, newest first, and the number of open todos in all. */
export const TodoPageSchema = z.strictObject({
  todos: z.array(TodoSchema).max(TODO_LIST_MAX),
  openCount: z.number().int().min(0),
  /** The chats that have at least one todo (for the chat filter), most recent first. */
  chats: z.array(z.strictObject({ chatType: TodoChatTypeSchema, chatId: z.string(), chatTitle: z.string().nullable() })).max(500),
  /** The senders of the todos of the chat in the filter (for the person filter), most recent first. Empty when the filter has no chat. */
  senders: z.array(z.strictObject({ senderId: z.string(), senderName: z.string().nullable() })).max(500),
});
export type TodoPage = z.infer<typeof TodoPageSchema>;
