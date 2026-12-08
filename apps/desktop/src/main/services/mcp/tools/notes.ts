import {
  GET_CHAT_NOTES_TOOL_NAME,
  UPDATE_CHAT_NOTES_TOOL_NAME,
  NOTES_CONFLICT,
  GetChatNotesInputSchema,
  UpdateChatNotesInputSchema,
  type GetChatNotesOutput,
  type UpdateChatNotesOutput,
} from '@line-agent/contracts';
import { ChatNotesError, McpDomainError } from '@line-agent/database';
import type { InternalToolHandler, JobContext, McpToolDeps } from './types.js';

/**
 * get_chat_notes and update_chat_notes. The repository derives the chat from the job row (a chat job) or from the call (Primary Admin,
 * internal:ui) and audits every call and refusal. A write that names an old version returns the current note with `status: 'conflict'`.
 */
export async function callChatNotes(
  deps: McpToolDeps,
  toolName: typeof GET_CHAT_NOTES_TOOL_NAME | typeof UPDATE_CHAT_NOTES_TOOL_NAME,
  rawArguments: Record<string, unknown>,
  context: JobContext,
  signal: AbortSignal,
): Promise<GetChatNotesOutput | UpdateChatNotesOutput> {
  const access = deps.options.chatNotes;
  if (!access) throw new McpDomainError('SCOPE_DENIED', 'The chat notes are unavailable.');
  const schema = toolName === GET_CHAT_NOTES_TOOL_NAME ? GetChatNotesInputSchema : UpdateChatNotesInputSchema;
  const parsed = schema.safeParse(rawArguments);
  const requested = parsed.success ? parsed.data.chat : undefined;
  return deps.track(() => deps.options.tokens.executeForInternalAgent<GetChatNotesOutput | UpdateChatNotesOutput>({
    context, toolName, signal,
    ...(requested ? { requestedNotesChat: requested } : {}),
    execute: async ({ notesChat }) => {
      if (!parsed.success) throw new McpDomainError('INVALID_INPUT', parsed.error.issues[0]?.message ?? 'Invalid arguments.');
      if (!notesChat) throw new McpDomainError('SCOPE_DENIED', 'The chat notes are unavailable.');
      if (toolName === GET_CHAT_NOTES_TOOL_NAME) {
        const note = await access.read(notesChat);
        return { data: { toolName: GET_CHAT_NOTES_TOOL_NAME, ...note }, resultCount: note.version === 0 ? 0 : 1 };
      }
      const input = parsed.data as { text: string; baseVersion: number };
      let written;
      try {
        written = await access.write(notesChat, { text: input.text, baseVersion: input.baseVersion, author: 'agent', jobId: context.jobId });
      } catch (error) {
        if (error instanceof ChatNotesError) {
          throw new McpDomainError(error.code === 'TOO_LARGE' ? 'INVALID_INPUT' : 'SCOPE_DENIED', error.message, { cause: error });
        }
        throw error;
      }
      if (written.status === 'saved') return { data: { toolName: UPDATE_CHAT_NOTES_TOOL_NAME, status: 'saved' as const, version: written.version }, resultCount: 1 };
      return { data: { toolName: UPDATE_CHAT_NOTES_TOOL_NAME, status: 'conflict' as const, code: NOTES_CONFLICT, ...written.note }, resultCount: 0, refused: 'INVALID_INPUT' as const };
    },
  }), signal);
}

export const notesHandler: InternalToolHandler = {
  names: [GET_CHAT_NOTES_TOOL_NAME, UPDATE_CHAT_NOTES_TOOL_NAME],
  // Like set_chat_rules, a write that already committed is reported, not turned into an error by a late release.
  finalCheck: (name) => name === GET_CHAT_NOTES_TOOL_NAME,
  call: (deps, { name, rawArgs, context, signal }) => callChatNotes(
    deps, name as typeof GET_CHAT_NOTES_TOOL_NAME | typeof UPDATE_CHAT_NOTES_TOOL_NAME, rawArgs, context, signal),
  respond: (_name, output) => {
    const notes = output as GetChatNotesOutput | UpdateChatNotesOutput;
    return {
      content: [{ type: 'text', text: JSON.stringify(notes) }],
      structuredContent: notes,
      isError: 'status' in notes && notes.status === 'conflict',
    };
  },
};
