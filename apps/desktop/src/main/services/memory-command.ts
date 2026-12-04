/**
 * `/記憶` of a person in the one-to-one chat: a local command. No Agent job and no Session message.
 * `/記憶` lists the private memories of the person: 20 for each page, newest first. `/記憶 <頁碼>` shows another page (the first page when absent).
 * `/記憶 封存 <id>` hides one memory of the person.
 * The principal comes from the account and the sender MID, never from the text.
 */
export type MemoryCommand =
  | { type: 'memory_list'; page?: number }
  | { type: 'memory_archive'; id: string }
  | { type: 'memory_usage' };

export const MEMORY_LIST_LIMIT = 20;
export const MEMORY_LINE_TEXT_MAX = 100;
export const MEMORY_COMMAND_USAGE = '用法：/記憶｜/記憶 <頁碼>｜/記憶 封存 <編號>（編號是清單中方括號內的文字）';
export const MEMORY_COMMAND_EMPTY = '目前沒有保存的記憶';
export const MEMORY_COMMAND_FAILED = '記憶指令執行失敗';
const MEMORY_COMMAND_FOOTER = '封存：/記憶 封存 <編號>｜換頁：/記憶 <頁碼>';
/** The largest page number that the parser accepts: a longer number is the usage text. */
const MEMORY_PAGE_MAX = 1_000_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Parses the text without the Agent mention (already trimmed). Anything that does not start with `/記憶` is not a memory command. */
export function parseMemoryCommand(text: string): MemoryCommand | null {
  const match = /^\/記憶(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const argument = (match[1] ?? '').trim();
  if (argument === '') return { type: 'memory_list' };
  if (/^\d+$/.test(argument)) {
    const page = Number(argument);
    return page >= 1 && page <= MEMORY_PAGE_MAX ? { type: 'memory_list', page } : { type: 'memory_usage' };
  }
  const archive = /^封存\s+(\S+)$/.exec(argument);
  return archive && UUID_PATTERN.test(archive[1]!) ? { type: 'memory_archive', id: archive[1]!.toLowerCase() } : { type: 'memory_usage' };
}

/** What the command needs from the memory store. Every method is scoped to the principal. `list` skips `offset` newer memories. */
export interface MemoryCommandStore {
  list(principalId: string, limit: number, offset: number): Promise<Array<{ id: string; text: string }>>;
  /** The count of the private memories of the principal. */
  count(principalId: string): Promise<number>;
  archive(principalId: string, id: string): Promise<boolean>;
}

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The reply text of one command. The caller derives `principalId` from the account and the sender MID. */
export async function executeMemoryCommand(store: MemoryCommandStore, principalId: string, command: MemoryCommand): Promise<string> {
  if (command.type === 'memory_usage') return MEMORY_COMMAND_USAGE;
  if (command.type === 'memory_archive') {
    return await store.archive(principalId, command.id) ? `已封存記憶 [${command.id}]` : `找不到這筆記憶，只能封存你自己的記憶：[${command.id}]`;
  }
  const page = command.page ?? 1;
  const total = await store.count(principalId);
  if (total === 0) return MEMORY_COMMAND_EMPTY;
  const pages = Math.ceil(total / MEMORY_LIST_LIMIT);
  if (page > pages) return `沒有第 ${page} 頁，記憶共 ${pages} 頁`;
  const memories = await store.list(principalId, MEMORY_LIST_LIMIT, (page - 1) * MEMORY_LIST_LIMIT);
  if (memories.length === 0) return MEMORY_COMMAND_EMPTY;
  const lines = memories.map((memory) => `[${memory.id}] ${Array.from(flat(memory.text)).slice(0, MEMORY_LINE_TEXT_MAX).join('')}`);
  return [`記憶（第 ${page} 頁／共 ${pages} 頁，最新在前）`, ...lines, MEMORY_COMMAND_FOOTER].join('\n');
}
