import {
  GET_CHAT_NOTES_TOOL_NAME,
  GetChatNotesInputSchema,
  type GetChatNotesOutput,
} from '@line-agent/contracts';
import { McpDomainError } from '@line-agent/database';
import type { McpServiceOptions } from '../options.js';

type ChatNotesAccess = NonNullable<McpServiceOptions['chatNotes']>;
type NotesChat = Parameters<ChatNotesAccess['read']>[0];

/** get_chat_notes on the external endpoint, step 1: the access must exist, the arguments must parse, and `chat` is required. */
export function parseExternalChatNotes(
  deps: Pick<McpServiceOptions, 'chatNotes'>,
  rawArguments: Record<string, unknown>,
): { access: ChatNotesAccess; chat: NotesChat } {
  const access = deps.chatNotes;
  if (!access) throw new McpDomainError('SCOPE_DENIED', 'The chat notes are unavailable.');
  const parsed = GetChatNotesInputSchema.safeParse(rawArguments);
  if (!parsed.success || !parsed.data.chat) throw new McpDomainError('INVALID_INPUT', parsed.success ? 'chat is required.' : parsed.error.issues[0]?.message ?? 'Invalid arguments.');
  return { access, chat: parsed.data.chat };
}

/** get_chat_notes on the external endpoint, step 2: read only. The caller has checked the account scope. */
export async function readExternalChatNotes(access: ChatNotesAccess, chat: NotesChat): Promise<GetChatNotesOutput> {
  return { toolName: GET_CHAT_NOTES_TOOL_NAME, ...await access.read(chat) };
}
