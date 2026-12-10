import {
  ADD_CHAT_DOWNLOAD_FOLDER_TOOL_NAME,
  CHAT_EXTRA_FOLDER_DESCRIPTION_MAX,
  CHAT_EXTRA_FOLDER_LIMIT,
  LIST_CHAT_DOWNLOAD_FOLDERS_TOOL_NAME,
  REMOVE_CHAT_DOWNLOAD_FOLDER_TOOL_NAME,
  SET_CHAT_DEFAULT_DOWNLOAD_FOLDER_TOOL_NAME,
  SET_CHAT_DOWNLOAD_FOLDER_DESCRIPTION_TOOL_NAME,
} from '@line-agent/contracts';

/**
 * Internal-only download folder tools (never in MCP_TOOL_DEFINITIONS). Offered only to the Primary Admin and the Agent room;
 * tools/call checks the principal again. They do what Settings and the gear dialog do for the extra attachment folders of a chat.
 */
const CHAT_FOLDER_TARGET_JSON_PROPERTIES = {
  accountId: { type: 'string', description: 'LINE account of the chat. Give it with `chatType` and `chatId`. In the Agent room, it is required when you name a chat. A job from LINE uses its own account.' },
  chatType: { type: 'string', enum: ['direct', 'group', 'room', 'community'], description: 'Chat type. Give it with `chatId`. To use the chat of this job, omit both (not possible in the Agent room).' },
  chatId: { type: 'string', minLength: 1, maxLength: 256, description: 'Take `chatId` from `list_targets`. Give it with `chatType`.' },
} as const;
const CHAT_FOLDER_TARGET_GUIDANCE = ' The default chat is the chat of this job. An admin job can name another chat of the same account with `chatType` and `chatId` (and `accountId` in the Agent room). Valid chats: direct, group, room and community chats. The fixed attachment location does not change. A download folder is an extra place that receives copies of new attachments.';
const CHAT_FOLDER_ERROR_GUIDANCE = ' When the call fails: tell the admin the real `error.code`. Codes: NOT_ABSOLUTE, NOT_DIRECTORY, REPARSE_POINT, PROTECTED_FOLDER, OTHER_CHAT_FOLDER, ACCESS_DENIED, UNREACHABLE, DUPLICATE_FOLDER, LIMIT_REACHED, NOT_FOUND, FAILED, INVALID_FOLDER, FIXED_FOLDER, TARGET_REQUIRED, CHAT_NOT_FOUND, ACCOUNT_MISMATCH, INVALID_INPUT.';
export const LIST_CHAT_DOWNLOAD_FOLDERS_TOOL_DEFINITION = {
  name: LIST_CHAT_DOWNLOAD_FOLDERS_TOOL_NAME,
  description: 'Lists the download folders of one chat: the fixed attachment location, the default folder and the classification folders (`folderId`, `path`, `description`). Each folder has the copy counts `queued`, `claimed`, `completed` and `failed`.' + CHAT_FOLDER_TARGET_GUIDANCE,
  inputSchema: { type: 'object', additionalProperties: false, properties: { ...CHAT_FOLDER_TARGET_JSON_PROPERTIES } },
} as const;
export const ADD_CHAT_DOWNLOAD_FOLDER_TOOL_DEFINITION = {
  name: ADD_CHAT_DOWNLOAD_FOLDER_TOOL_NAME,
  description: `Adds a classification folder to one chat. \`path\` is a folder name or a relative path with "/" inside the 附件 folder of the chat, for example "invoices" or "2026/invoices". The tool creates the folder when it does not exist. The tool refuses an absolute path (FIXED_FOLDER), "..", a link and an invalid Windows name (INVALID_FOLDER). \`description\` (1 to ${CHAT_EXTRA_FOLDER_DESCRIPTION_MAX} characters) tells the classifier which attachments belong there. A chat has ${CHAT_EXTRA_FOLDER_LIMIT} classification folders at most. Add each path once.` + CHAT_FOLDER_TARGET_GUIDANCE + CHAT_FOLDER_ERROR_GUIDANCE,
  inputSchema: { type: 'object', additionalProperties: false, required: ['path', 'description'], properties: { ...CHAT_FOLDER_TARGET_JSON_PROPERTIES,
    path: { type: 'string', minLength: 1, maxLength: 1024 }, description: { type: 'string', minLength: 1, maxLength: CHAT_EXTRA_FOLDER_DESCRIPTION_MAX } } },
} as const;
export const SET_CHAT_DOWNLOAD_FOLDER_DESCRIPTION_TOOL_DEFINITION = {
  name: SET_CHAT_DOWNLOAD_FOLDER_DESCRIPTION_TOOL_NAME,
  description: `Changes the \`description\` (1 to ${CHAT_EXTRA_FOLDER_DESCRIPTION_MAX} characters) of one classification folder of a chat. Take \`folderId\` from \`list_chat_download_folders\`.` + CHAT_FOLDER_TARGET_GUIDANCE + CHAT_FOLDER_ERROR_GUIDANCE,
  inputSchema: { type: 'object', additionalProperties: false, required: ['folderId', 'description'], properties: { ...CHAT_FOLDER_TARGET_JSON_PROPERTIES,
    folderId: { type: 'string', format: 'uuid' }, description: { type: 'string', minLength: 1, maxLength: CHAT_EXTRA_FOLDER_DESCRIPTION_MAX } } },
} as const;
export const SET_CHAT_DEFAULT_DOWNLOAD_FOLDER_TOOL_DEFINITION = {
  name: SET_CHAT_DEFAULT_DOWNLOAD_FOLDER_TOOL_NAME,
  description: 'The default folder of every chat is fixed to the 附件 folder of the chat. This tool changes nothing and always returns FIXED_FOLDER.' + CHAT_FOLDER_TARGET_GUIDANCE + CHAT_FOLDER_ERROR_GUIDANCE,
  inputSchema: { type: 'object', additionalProperties: false, required: ['path'], properties: { ...CHAT_FOLDER_TARGET_JSON_PROPERTIES, path: { type: 'string', minLength: 1, maxLength: 1024 } } },
} as const;
export const REMOVE_CHAT_DOWNLOAD_FOLDER_TOOL_DEFINITION = {
  name: REMOVE_CHAT_DOWNLOAD_FOLDER_TOOL_NAME,
  description: 'Removes one classification folder of a chat (`folderId` from `list_chat_download_folders`), or clears the default folder (`clearDefault: true`). Give exactly one of them. Waiting copies stop. The files on disk stay. Before the call: ask the admin to confirm.' + CHAT_FOLDER_TARGET_GUIDANCE + CHAT_FOLDER_ERROR_GUIDANCE,
  inputSchema: { type: 'object', additionalProperties: false, properties: { ...CHAT_FOLDER_TARGET_JSON_PROPERTIES,
    folderId: { type: 'string', format: 'uuid' }, clearDefault: { const: true } } },
} as const;
export const CHAT_FOLDER_TOOLS = [LIST_CHAT_DOWNLOAD_FOLDERS_TOOL_DEFINITION, ADD_CHAT_DOWNLOAD_FOLDER_TOOL_DEFINITION, SET_CHAT_DOWNLOAD_FOLDER_DESCRIPTION_TOOL_DEFINITION,
  SET_CHAT_DEFAULT_DOWNLOAD_FOLDER_TOOL_DEFINITION, REMOVE_CHAT_DOWNLOAD_FOLDER_TOOL_DEFINITION] as const;
/**
 * The same tools as a whitelisted user's job sees them (own-chat authority): no chat target, no default folder tool, and `path` is a
 * subfolder of the default folder. tools/call applies the limits again; these definitions are only a hint.
 */
const OWN_CHAT_FOLDER_GUIDANCE = ' This tool acts on the chat of this job. The default folder of the chat is fixed. Only the admin can change the default folder.';
const OWN_CHAT_FOLDER_ERROR_GUIDANCE = ' When the call fails: tell the user the real `error.code`. Codes: NO_DEFAULT_FOLDER, INVALID_SUBFOLDER, OUTSIDE_DEFAULT_FOLDER, FIXED_FOLDER, NOT_DIRECTORY, PROTECTED_FOLDER, ACCESS_DENIED, UNREACHABLE, DUPLICATE_FOLDER, LIMIT_REACHED, NOT_FOUND, FAILED, TARGET_NOT_ALLOWED, ADMIN_ONLY, CHAT_NOT_FOUND, INVALID_INPUT.';
export const OWN_CHAT_FOLDER_TOOLS = [
  { name: LIST_CHAT_DOWNLOAD_FOLDERS_TOOL_NAME,
    description: 'Lists the download folders of this chat: the default folder and the classification folders (`folderId`, `path`, `description`). Each folder has the copy counts `queued`, `claimed`, `completed` and `failed`.' + OWN_CHAT_FOLDER_GUIDANCE,
    inputSchema: { type: 'object', additionalProperties: false, properties: {} } },
  { name: ADD_CHAT_DOWNLOAD_FOLDER_TOOL_NAME,
    description: `Adds a classification folder to this chat. \`path\` is a subfolder name or a relative path with "/" under the default folder of the chat, for example "invoices" or "2026/invoices". The tool creates the folder when the folder does not exist. The tool refuses "..", a drive letter, a network path, a reserved Windows name and the characters < > : " | ? * \\. \`description\` (1 to ${CHAT_EXTRA_FOLDER_DESCRIPTION_MAX} characters) tells the classifier which attachments belong there. A chat has ${CHAT_EXTRA_FOLDER_LIMIT} classification folders at most. Add each folder once. The chat needs a default folder.` + OWN_CHAT_FOLDER_GUIDANCE + OWN_CHAT_FOLDER_ERROR_GUIDANCE,
    inputSchema: { type: 'object', additionalProperties: false, required: ['path', 'description'], properties: {
      path: { type: 'string', minLength: 1, maxLength: 1024, description: 'Subfolder name or relative path under the default folder.' },
      description: { type: 'string', minLength: 1, maxLength: CHAT_EXTRA_FOLDER_DESCRIPTION_MAX } } } },
  { name: SET_CHAT_DOWNLOAD_FOLDER_DESCRIPTION_TOOL_NAME,
    description: `Changes the \`description\` (1 to ${CHAT_EXTRA_FOLDER_DESCRIPTION_MAX} characters) of one classification folder of this chat. Take \`folderId\` from \`list_chat_download_folders\`.` + OWN_CHAT_FOLDER_GUIDANCE + OWN_CHAT_FOLDER_ERROR_GUIDANCE,
    inputSchema: { type: 'object', additionalProperties: false, required: ['folderId', 'description'], properties: {
      folderId: { type: 'string', format: 'uuid' }, description: { type: 'string', minLength: 1, maxLength: CHAT_EXTRA_FOLDER_DESCRIPTION_MAX } } } },
  { name: REMOVE_CHAT_DOWNLOAD_FOLDER_TOOL_NAME,
    description: 'Removes one classification folder setting of this chat (`folderId` from `list_chat_download_folders`). The folder and its files stay on disk. Waiting copies stop.' + OWN_CHAT_FOLDER_GUIDANCE + OWN_CHAT_FOLDER_ERROR_GUIDANCE,
    inputSchema: { type: 'object', additionalProperties: false, required: ['folderId'], properties: { folderId: { type: 'string', format: 'uuid' } } } },
] as const;
