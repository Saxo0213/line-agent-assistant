import type { Todo, TodoSettableStatus, WritableConversationKey } from '@line-agent/contracts';

/** `/待辦` and `/todo` of the Primary Administrator in the one-to-one chat. `usage` is a malformed command. */
export type TodoCommand =
  | { type: 'todo_list' }
  | { type: 'todo_set'; status: Extract<TodoSettableStatus, 'done' | 'dismissed'>; numbers: number[] }
  | { type: 'todo_usage' };

export const TODO_LIST_LINES_MAX = 30;
export const TODO_LINE_TEXT_MAX = 40;
/** A list that the command sent is valid for this long. */
export const TODO_LIST_TTL_MS = 30 * 60_000;
export const TODO_NUMBER_MAX = 999;
export const TODO_COMMAND_FOOTER = '輸入 /待辦 完成 1 3 或 /待辦 忽略 2-4';
export const TODO_COMMAND_USAGE = '用法：/待辦｜/待辦 完成 1 3｜/待辦 忽略 2-4（編號可用空格、逗號或 a-b 範圍）';
export const TODO_COMMAND_EXPIRED = '清單已過期，請先輸入 /待辦';
export const TODO_COMMAND_EMPTY = '沒有未完成的待辦';
export const TODO_COMMAND_FAILED = '待辦指令執行失敗';

/**
 * Numbers separated by spaces, `,`, `，` or `、`; a range is `a-b`. Returns the numbers without duplicates in the order given.
 * Null when the argument is empty or has a token that is not a number or a range.
 */
export function parseTodoNumbers(argument: string): number[] | null {
  const tokens = argument.split(/[\s,，、]+/).filter((token) => token !== '');
  if (tokens.length === 0) return null;
  const seen = new Set<number>();
  const numbers: number[] = [];
  const add = (value: number): void => { if (!seen.has(value)) { seen.add(value); numbers.push(value); } };
  for (const token of tokens) {
    const match = /^(\d{1,6})(?:-(\d{1,6}))?$/.exec(token);
    if (!match) return null;
    const from = Number(match[1]);
    const to = match[2] === undefined ? from : Number(match[2]);
    if (from < 1 || to < from || to > TODO_NUMBER_MAX) return null;
    for (let value = from; value <= to; value += 1) add(value);
  }
  return numbers;
}

/** Parses the text without the Agent mention (already trimmed). Anything that does not start with `/待辦` or `/todo` is not a todo command. */
export function parseTodoCommand(text: string): TodoCommand | null {
  const match = /^\/(?:待辦|todo)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  const argument = (match[1] ?? '').trim();
  if (argument === '') return { type: 'todo_list' };
  const word = /^(\S+)(?:\s+([\s\S]*))?$/.exec(argument)!;
  const action = word[1]!.toLowerCase();
  const status = action === '完成' || action === 'done' ? 'done' : action === '忽略' || action === 'ignore' ? 'dismissed' : null;
  if (!status) return { type: 'todo_usage' };
  const numbers = parseTodoNumbers(word[2] ?? '');
  return numbers ? { type: 'todo_set', status, numbers } : { type: 'todo_usage' };
}

const taipeiParts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

/** `M/D HH:mm` in Asia/Taipei. */
export function formatTodoTime(date: Date): string {
  const part = (type: string): string => taipeiParts.formatToParts(date).find((item) => item.type === type)?.value ?? '';
  return `${Number(part('month'))}/${Number(part('day'))} ${part('hour') === '24' ? '00' : part('hour')}:${part('minute')}`;
}

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** One list line: `<n>. <chat title>｜<sender name>｜<M/D HH:mm Taipei>｜<text, cut to 40 characters>`. */
export function formatTodoLine(number: number, todo: Pick<Todo, 'chatTitle' | 'senderName' | 'createdAt' | 'text'>): string {
  const text = Array.from(flat(todo.text)).slice(0, TODO_LINE_TEXT_MAX).join('');
  return `${number}. ${flat(todo.chatTitle ?? '') || '未知聊天室'}｜${flat(todo.senderName ?? '') || '未知'}｜${formatTodoTime(new Date(todo.createdAt))}｜${text}`;
}

/** The reply to `/待辦` (oldest first). The shown todos are the ones that the numbers point to. */
export function formatTodoList(todos: readonly Todo[]): { text: string; shown: Todo[] } {
  if (todos.length === 0) return { text: TODO_COMMAND_EMPTY, shown: [] };
  const shown = todos.slice(0, TODO_LIST_LINES_MAX);
  const lines = [`待辦（未完成 ${todos.length} 件）`, ...shown.map((todo, index) => formatTodoLine(index + 1, todo))];
  if (todos.length > shown.length) lines.push(`另有 ${todos.length - shown.length} 件，請到 App 查看`);
  lines.push(TODO_COMMAND_FOOTER);
  return { text: lines.join('\n'), shown: [...shown] };
}

export interface TodoCommandStore {
  list(filter: { status: 'open' }): Promise<Todo[]>;
  get(todoId: string): Promise<Todo | null>;
  update(todoId: string, status: TodoSettableStatus): Promise<Todo>;
}

export interface TodoCommandServiceOptions {
  store: TodoCommandStore;
  /** Called after at least one todo changed (the App page reloads). */
  onChanged(): void;
  now?: () => number;
}

const chatKey = (key: WritableConversationKey): string => JSON.stringify([key.accountId, key.chatType, key.chatId]);
const NUMBER_LIST_SHOWN_MAX = 10;
const joinNumbers = (numbers: readonly number[]): string =>
  numbers.length <= NUMBER_LIST_SHOWN_MAX
    ? numbers.join('、')
    : `${numbers.slice(0, NUMBER_LIST_SHOWN_MAX).join('、')}…（共 ${numbers.length} 個）`;

/** Runs the todo command and gives the reply text. The last list of each chat stays in memory for 30 minutes. */
export class TodoCommandService {
  private readonly lists = new Map<string, { at: number; todoIds: string[] }>();

  constructor(private readonly options: TodoCommandServiceOptions) {}

  private now(): number { return this.options.now?.() ?? Date.now(); }

  async execute(key: WritableConversationKey, command: TodoCommand): Promise<string> {
    if (command.type === 'todo_usage') return TODO_COMMAND_USAGE;
    if (command.type === 'todo_list') {
      // The store lists the newest first.
      const open = (await this.options.store.list({ status: 'open' })).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.todoId.localeCompare(b.todoId));
      const { text, shown } = formatTodoList(open);
      this.lists.set(chatKey(key), { at: this.now(), todoIds: shown.map((todo) => todo.todoId) });
      return text;
    }
    const list = this.lists.get(chatKey(key));
    if (!list || this.now() - list.at > TODO_LIST_TTL_MS) {
      this.lists.delete(chatKey(key));
      return TODO_COMMAND_EXPIRED;
    }
    const changed: number[] = [];
    const missing: number[] = [];
    const handled: number[] = [];
    for (const number of command.numbers) {
      const todoId = list.todoIds[number - 1];
      if (todoId === undefined) { missing.push(number); continue; }
      const todo = await this.options.store.get(todoId);
      if (!todo || todo.status !== 'open') { handled.push(number); continue; }
      try { await this.options.store.update(todoId, command.status); changed.push(number); }
      catch (error) {
        if (error instanceof Error && error.name === 'TodoError') handled.push(number); else throw error;
      }
    }
    if (changed.length > 0) this.options.onChanged();
    const lines: string[] = [];
    if (changed.length > 0) lines.push(`${command.status === 'done' ? '已完成' : '已忽略'} ${changed.length} 件：${joinNumbers(changed)}`);
    if (missing.length > 0) lines.push(`找不到編號：${joinNumbers(missing)}`);
    if (handled.length > 0) lines.push(`已處理過：${joinNumbers(handled)}`);
    return lines.join('\n');
  }
}
