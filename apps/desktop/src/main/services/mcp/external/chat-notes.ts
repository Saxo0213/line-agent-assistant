import { GET_CHAT_NOTES_TOOL_NAME, type GetChatNotesOutput } from '@line-agent/contracts';
import { requireAuthorizedAccount } from '../guards/account-scope.js';
import { parseExternalChatNotes, readExternalChatNotes } from '../tools/external-chat-notes.js';
import type { ExternalToolDeps, ExternalToolHandler } from './types.js';

/** Runs get_chat_notes on the external endpoint. Order: access and arguments, account scope, read. */
export async function runExternalChatNotes(
  deps: Pick<ExternalToolDeps['options'], 'chatNotes'>,
  rawArguments: Record<string, unknown>,
  authorizedAccountIds: readonly string[],
): Promise<GetChatNotesOutput> {
  const { access, chat } = parseExternalChatNotes(deps, rawArguments);
  requireAuthorizedAccount(authorizedAccountIds, chat.accountId);
  return readExternalChatNotes(access, chat);
}

/** get_chat_notes on the external endpoint: read only, with `chat`. update_chat_notes is not offered here. The access check stays inside the transaction. */
export const externalChatNotesHandler: ExternalToolHandler<undefined, GetChatNotesOutput> = {
  names: [GET_CHAT_NOTES_TOOL_NAME],
  prepare: () => undefined,
  stageOptions: () => ({}),
  async stage(deps, ctx, _resources, { authorizedAccountIds }) {
    const data = await runExternalChatNotes(deps.options, ctx.rawArgs, authorizedAccountIds);
    return { data, resultCount: data.version === 0 ? 0 : 1 };
  },
  async run(_deps, _ctx, _resources, staged) {
    return { kind: 'result', data: staged, isError: false };
  },
};
