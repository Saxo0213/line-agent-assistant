import { basename as basenameOf, isAbsolute as isAbsolutePath, relative as relativePath, sep as pathSeparator } from 'node:path';
import {
  CHAT_EXTRA_FOLDER_LIMIT,
  LIST_CHAT_DOWNLOAD_FOLDERS_TOOL_NAME,
  ADD_CHAT_DOWNLOAD_FOLDER_TOOL_NAME,
  SET_CHAT_DOWNLOAD_FOLDER_DESCRIPTION_TOOL_NAME,
  SET_CHAT_DEFAULT_DOWNLOAD_FOLDER_TOOL_NAME,
  REMOVE_CHAT_DOWNLOAD_FOLDER_TOOL_NAME,
  CHAT_DOWNLOAD_FOLDER_TOOL_NAMES,
  ListChatDownloadFoldersToolInputSchema,
  AddChatDownloadFolderToolInputSchema,
  SetChatDownloadFolderDescriptionToolInputSchema,
  SetChatDefaultDownloadFolderToolInputSchema,
  RemoveChatDownloadFolderToolInputSchema,
  type ChatDownloadFolderToolName,
  type McpInternalToolName,
  type WritableConversationKey,
} from '@line-agent/contracts';
import { CHAT_FOLDER_ADMIN_ONLY_MESSAGE, type ChatFolderScope, McpDomainError } from '@line-agent/database';
import type { McpServiceOptions } from '../options.js';
import { formatValidationIssues } from './shared.js';
import type { InternalStagedToolHandler } from './types.js';

type ChatFolderOutput = { data: unknown } | { error: { code: string; message?: string } };

type Staged =
  | { kind: 'invalid'; message: string }
  | { kind: 'error'; code: string; message: string }
  | { kind: 'target'; key: WritableConversationKey; args: Record<string, unknown>; scope: ChatFolderScope };

const notPermitted = { error: { code: 'chat_folder_not_permitted' } } as const;

/**
 * Download folder tools. The principal (Primary Admin or Agent room) is re-resolved and audited inside the short authorization
 * transaction, which also parses the input and resolves the target chat from the job row; the folder work runs after it commits,
 * through the same service calls and path checks as the Settings and gear dialog actions. Result codes are the real folder codes.
 */
export const chatFolderHandler: InternalStagedToolHandler<NonNullable<McpServiceOptions['chatFolders']>, Staged> = {
  kind: 'staged',
  // The same array that isChatDownloadFolderToolName tests, so the table names equal the predicate set.
  names: CHAT_DOWNLOAD_FOLDER_TOOL_NAMES,
  finalCheck: (name) => name === LIST_CHAT_DOWNLOAD_FOLDERS_TOOL_NAME,
  prepare: (deps) => {
    const storage = deps.options.chatFolders;
    if (!storage) return { ok: false, output: notPermitted };
    return { ok: true, resources: storage };
  },
  stageInput: ({ name, rawArgs }) => {
    const requestedAccountId = typeof rawArgs.accountId === 'string' && rawArgs.accountId.trim() ? rawArgs.accountId.trim() : undefined;
    return { toolName: name as McpInternalToolName, ...(requestedAccountId ? { requestedAccountId } : {}) };
  },
  stage: async (_deps, { name, rawArgs: rawArguments, context }, _storage, { client, authorizedAccountIds, chatFolderScope, permissions }) => {
    const toolName = name as ChatDownloadFolderToolName;
    // The authority is derived by the repository from the durable job row in this transaction; never from the arguments.
    // Absent means the narrower authority (fail closed).
    const authority: ChatFolderScope = chatFolderScope ?? 'own_chat';
    const schema = toolName === LIST_CHAT_DOWNLOAD_FOLDERS_TOOL_NAME ? ListChatDownloadFoldersToolInputSchema
      : toolName === ADD_CHAT_DOWNLOAD_FOLDER_TOOL_NAME ? AddChatDownloadFolderToolInputSchema
        : toolName === SET_CHAT_DOWNLOAD_FOLDER_DESCRIPTION_TOOL_NAME ? SetChatDownloadFolderDescriptionToolInputSchema
          : toolName === SET_CHAT_DEFAULT_DOWNLOAD_FOLDER_TOOL_NAME ? SetChatDefaultDownloadFolderToolInputSchema
            : RemoveChatDownloadFolderToolInputSchema;
    const parsed = schema.safeParse(rawArguments);
    if (!parsed.success) return { data: { kind: 'invalid', message: formatValidationIssues(parsed.error) }, resultCount: 0 };
    const { accountId, chatType, chatId, ...args } = parsed.data as { accountId?: string; chatType?: WritableConversationKey['chatType']; chatId?: string } & Record<string, unknown>;
    // The own chat of the job comes from the durable job row; an Agent room job has no account and no chat.
    const job = (await client.query<{ account_id: string | null; chat_type: string | null; chat_id: string | null; free_mode: boolean | null; source_type: string | null }>(
      'SELECT account_id, chat_type, chat_id, free_mode, source_type FROM agent_jobs WHERE job_id = $1', [context.jobId])).rows[0];
    // A free-mode member job (principal user with FREE_MODE_MEMBER_ID) never reaches 附件: the tool refuses every action.
    if (job?.source_type === 'line' && job.free_mode === true) {
      return { data: { kind: 'error', code: 'PERMISSION_DENIED', message: 'This job does not have permission to use this tool.' }, resultCount: 0, refused: 'PERMISSION_DENIED' as const };
    }
    let key: WritableConversationKey;
    if (authority === 'own_chat') {
      // A member job: listing needs chat_folder.read, every change needs chat_folder.write (re-resolved for this call; absent fails closed).
      const needed = toolName === LIST_CHAT_DOWNLOAD_FOLDERS_TOOL_NAME ? 'chat_folder.read' : 'chat_folder.write';
      if (permissions?.[needed] !== 'ALLOW') {
        return { data: { kind: 'error', code: 'PERMISSION_DENIED', message: 'This job does not have permission to use this tool.' }, resultCount: 0, refused: 'PERMISSION_DENIED' as const };
      }
      // Whitelisted user: only the chat of the job. Any explicit target that is not that chat is refused and audited.
      const ownType = job?.chat_type;
      const own: WritableConversationKey | null = job?.account_id && job.chat_id && (ownType === 'direct' || ownType === 'group' || ownType === 'room' || ownType === 'community')
        ? { accountId: job.account_id, chatType: ownType, chatId: job.chat_id } : null;
      if (!own) return { data: { kind: 'error', code: 'TARGET_NOT_ALLOWED', message: 'This job has no chat of its own.' }, resultCount: 0, refused: 'SCOPE_DENIED' as const };
      const explicit = chatType !== undefined || chatId !== undefined || accountId !== undefined;
      if (explicit && (chatType !== own.chatType || chatId !== own.chatId || (accountId !== undefined && accountId !== own.accountId))) {
        return { data: { kind: 'error', code: 'TARGET_NOT_ALLOWED', message: 'You may manage the download folders of this chat only.' }, resultCount: 0, refused: 'SCOPE_DENIED' as const };
      }
      if (toolName === SET_CHAT_DEFAULT_DOWNLOAD_FOLDER_TOOL_NAME || (toolName === REMOVE_CHAT_DOWNLOAD_FOLDER_TOOL_NAME && args.clearDefault === true)) {
        return { data: { kind: 'error', code: 'ADMIN_ONLY', message: 'Only the admin can set or clear the default folder.' }, resultCount: 0, refused: 'PERMISSION_DENIED' as const };
      }
      key = own;
    } else if (chatType !== undefined && chatId !== undefined) {
      const account = accountId ?? job?.account_id ?? undefined;
      if (!account) return { data: { kind: 'error', code: 'TARGET_REQUIRED', message: 'Give accountId, chatType and chatId in the Agent room.' }, resultCount: 0 };
      if ((job?.account_id && account !== job.account_id) || !authorizedAccountIds.includes(account)) {
        return { data: { kind: 'error', code: 'ACCOUNT_MISMATCH', message: 'The chat must belong to the LINE account of this job.' }, resultCount: 0 };
      }
      key = { accountId: account, chatType, chatId };
    } else {
      const ownType = job?.chat_type;
      const own: WritableConversationKey | null = job?.account_id && job.chat_id && (ownType === 'direct' || ownType === 'group' || ownType === 'room' || ownType === 'community')
        ? { accountId: job.account_id, chatType: ownType, chatId: job.chat_id } : null;
      if (!own) return { data: { kind: 'error', code: 'TARGET_REQUIRED', message: 'This job has no chat of its own. Give accountId, chatType and chatId.' }, resultCount: 0 };
      key = own;
    }
    const exists = await client.query('SELECT 1 FROM conversations WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3 LIMIT 1', [key.accountId, key.chatType, key.chatId]);
    if (exists.rowCount !== 1) return { data: { kind: 'error', code: 'CHAT_NOT_FOUND', message: 'No such chat.' }, resultCount: 0 };
    return { data: { kind: 'target', key, args, scope: authority }, resultCount: 1 };
  },
  run: async (_deps, { name }, storage, staged): Promise<ChatFolderOutput> => {
    const toolName = name as ChatDownloadFolderToolName;
    if (staged.kind === 'invalid') return { error: { code: 'INVALID_INPUT', message: staged.message } };
    if (staged.kind === 'error') return { error: { code: staged.code, message: staged.message } };
    const { key, args, scope } = staged;
    const ownChatOnly = scope === 'own_chat';
    const chat = { accountId: key.accountId, chatType: key.chatType, chatId: key.chatId };
    const failed = (result: { ok: false; code: string }) => ({ error: { code: result.code } });
    // A whitelisted user changes only classification folders of its own chat, never the default folder.
    const isClassified = async (folderId: string) => (await storage.getStatus(key)).folders.some((folder) => folder.folderId === folderId);
    if (toolName === LIST_CHAT_DOWNLOAD_FOLDERS_TOOL_NAME) {
      const status = await storage.getStatus(key);
      if (ownChatOnly) {
        // A member gets no absolute path: the default folder by its name, a classification folder by its path inside the default folder.
        const base = status.defaultFolder?.root ?? null;
        const relativeOf = (root: string): string => {
          const inside = base ? relativePath(base, root) : '';
          return base && inside && !inside.startsWith('..') && !isAbsolutePath(inside) ? inside.split(pathSeparator).join('/') : basenameOf(root);
        };
        const { root: defaultRoot, ...defaultRest } = status.defaultFolder ?? { root: '' };
        return { data: { toolName, ...chat, defaultFolder: status.defaultFolder ? { ...defaultRest, path: basenameOf(defaultRoot) } : null,
          folders: status.folders.map(({ root, ...folder }) => ({ ...folder, path: relativeOf(root) })),
          waitingClassification: status.waitingClassification, folderLimit: CHAT_EXTRA_FOLDER_LIMIT } };
      }
      // The fixed attachment location is an app-internal path; only the full authority gets it.
      return { data: { toolName, ...chat, fixedLocation: storage.fixedLocation, defaultFolder: status.defaultFolder, folders: status.folders,
        waitingClassification: status.waitingClassification, folderLimit: CHAT_EXTRA_FOLDER_LIMIT } };
    }
    if (toolName === ADD_CHAT_DOWNLOAD_FOLDER_TOOL_NAME) {
      const result = ownChatOnly ? await storage.addSubfolder(key, args.path as string, args.description as string)
        : await storage.addFolder(key, args.path as string, args.description as string);
      return result.ok ? { data: { toolName, ok: true, ...chat, folderId: result.folderId ?? null, ...(ownChatOnly ? {} : { root: result.root ?? null }), folderCount: result.count, historyCopyStarted: result.backfill ?? false } } : failed(result);
    }
    if (toolName === SET_CHAT_DOWNLOAD_FOLDER_DESCRIPTION_TOOL_NAME) {
      if (ownChatOnly && !await isClassified(args.folderId as string)) return { error: { code: 'NOT_FOUND' } };
      const result = await storage.setFolderDescription(key, args.folderId as string, args.description as string);
      return result.ok ? { data: { toolName, ok: true, ...chat, folderId: args.folderId } } : failed(result);
    }
    if (toolName === SET_CHAT_DEFAULT_DOWNLOAD_FOLDER_TOOL_NAME) {
      if (ownChatOnly) return { error: { code: 'ADMIN_ONLY' } };
      const result = await storage.setDefaultFolder(key, args.path as string);
      return result.ok ? { data: { toolName, ok: true, ...chat, folderId: result.folderId ?? null, root: result.root ?? null, historyCopyStarted: result.backfill ?? false } } : failed(result);
    }
    if (ownChatOnly && (args.clearDefault === true || !await isClassified(args.folderId as string))) return { error: { code: args.clearDefault === true ? 'ADMIN_ONLY' : 'NOT_FOUND' } };
    const folderId = args.clearDefault === true ? (await storage.getStatus(key)).defaultFolder?.folderId : (args.folderId as string | undefined);
    if (!folderId) return { error: { code: 'NOT_FOUND' } };
    const result = await storage.removeFolder(key, folderId);
    return result.ok ? { data: { toolName, ok: true, ...chat, folderId, folderCount: result.count } } : failed(result);
  },
  mapError: (error) => {
    if (error instanceof McpDomainError && error.code === 'PERMISSION_DENIED' && error.message === CHAT_FOLDER_ADMIN_ONLY_MESSAGE) return { error: { code: 'ADMIN_ONLY' } };
    if (error instanceof McpDomainError && (error.code === 'PERMISSION_DENIED' || error.code === 'SCOPE_DENIED')) return notPermitted;
    return undefined;
  },
  respond: (_name, output) => {
    const folders = output as ChatFolderOutput;
    if ('error' in folders) {
      return { content: [{ type: 'text', text: JSON.stringify({ error: folders.error }) }], isError: true };
    }
    return { content: [{ type: 'text', text: JSON.stringify(folders.data) }], structuredContent: folders.data, isError: false };
  },
};
