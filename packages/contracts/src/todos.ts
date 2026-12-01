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
/** A todo that was closed (done or dismissed) longer ago than this is deleted. */
export const TODO_RETENTION_DAYS = 90;
/** Most todos that one list call returns. */
export const TODO_LIST_MAX = 200;

/** A todo belongs to a group or a room. A direct chat never has todos. */
export const TodoChatTypeSchema = z.enum(['group', 'room']);
export type TodoChatType = z.infer<typeof TodoChatTypeSchema>;
/**
 * pending: an automatic capture that the judge has not decided yet (never listed, never counted).
 * skipped: the judge said that the message is not a todo.
 */
export const TodoStatusSchema = z.enum(['pending', 'open', 'skipped', 'done', 'dismissed']);
export type TodoStatus = z.infer<typeof TodoStatusSchema>;
/** The statuses that a list call can ask for. `pending` is never listed. */
export const TodoListStatusSchema = z.enum(['open', 'skipped', 'done', 'dismissed']);
/** The statuses that a caller can set. Only the judge sets `pending` and `skipped`; a `skipped` todo can only move to `open`. */
export const TodoSettableStatusSchema = z.enum(['open', 'done', 'dismissed']);
export type TodoSettableStatus = z.infer<typeof TodoSettableStatusSchema>;
/** mention: the message mentions the Primary Admin. reply: the message replies to a message of the Primary Admin. */
export const TodoSourceSchema = z.enum(['mention', 'reply', 'rule', 'agent', 'admin']);
export type TodoSource = z.infer<typeof TodoSourceSchema>;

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
});
export type Todo = z.infer<typeof TodoSchema>;

/** Filter of a list call. `since` keeps the todos that were created at or after that time. */
export const TodoListFilterSchema = z.strictObject({
  status: TodoListStatusSchema.optional(),
  since: z.iso.datetime({ offset: true }).optional(),
  chat: TodoChatRefSchema.optional(),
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
});
export type TodoPage = z.infer<typeof TodoPageSchema>;
