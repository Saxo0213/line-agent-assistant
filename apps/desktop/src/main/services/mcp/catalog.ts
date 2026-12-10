import {
  GET_CHAT_NOTES_TOOL_NAME,
  TODO_LIST_TOOL_NAME,
  MCP_TOOL_PERMISSIONS,
  type EffectivePermissions,
  type McpInternalToolName,
  type McpToolName,
  type TodoToolName,
} from '@line-agent/contracts';
import type { McpTokenRepository } from '@line-agent/database';
import type { InternalMcpCapability } from '../internal-mcp-capabilities.js';
import { ADMIN_TASK_TOOLS, JOB_TASK_TOOLS } from '../agent-task-tools.js';
import {
  AGENT_MEMORY_TOOL_DEFINITIONS,
  AGENT_ROOM_HISTORY_TOOL_DEFINITION,
  CHAT_FOLDER_TOOLS,
  CODEX_ASSIST_TOOL_DEFINITION,
  DELETE_FILES_TOOL_DEFINITION,
  EXTERNAL_SCHEDULE_TOOLS,
  EXTERNAL_SEND_TOOLS,
  EXTERNAL_SESSION_TOOLS,
  FORWARD_TO_SESSION_TOOL_DEFINITION,
  GET_CHAT_NOTES_TOOL_DEFINITION,
  GET_CHAT_RULES_TOOL_DEFINITION,
  GET_SUMMARY_GUIDE_TOOL_DEFINITION,
  MCP_EXTENSION_TOOL_DEFINITIONS,
  MCP_TOOL_DEFINITIONS,
  MEMBER_SEND_TO_TARGET_TOOL_DEFINITION,
  OWN_CHAT_FOLDER_TOOLS,
  READ_MESSAGE_ATTACHMENT_TOOL_DEFINITION,
  REPLY_PLAN_TOOL_DEFINITIONS,
  REQUEST_PERMISSION_TOOL_DEFINITION,
  SAVE_MESSAGE_ATTACHMENT_TOOL_DEFINITION,
  SCHEDULE_TOOLS,
  SEND_TOOLS,
  SET_CHAT_RULES_TOOL_DEFINITION,
  SET_SUMMARY_GUIDE_TOOL_DEFINITION,
  TODO_LIST_TOOL_DEFINITION,
  TODO_TOOL_DEFINITIONS,
  UPDATE_CHAT_NOTES_TOOL_DEFINITION,
  WORKER_TOOL_DEFINITIONS,
  type McpToolDefinition,
} from './definitions/index.js';
import type { McpServiceOptions } from './options.js';
import { DISABLED_NOTE_TOOLS } from './tools/archive-read.js';

type VerifiedInternalAccess = Awaited<ReturnType<McpTokenRepository['verifyInternalAgentAccess']>>;

/** The tools/list rule of the external endpoint. */
export function externalToolList(options: McpServiceOptions, toolScopes: readonly McpInternalToolName[]) {
  return [...[...MCP_TOOL_DEFINITIONS, ...(options.lineSend ? (options.externalSessions ? EXTERNAL_SEND_TOOLS : SEND_TOOLS) : []),
    ...(options.schedules ? EXTERNAL_SCHEDULE_TOOLS : []), ...(options.externalSessions ? EXTERNAL_SESSION_TOOLS : [])].filter((def) => !DISABLED_NOTE_TOOLS.has(def.name as McpToolName) && toolScopes.includes(def.name)
    && (options.chatResources || !def.name.startsWith('list_chat_') && !def.name.startsWith('get_chat_'))),
    ...(options.chatNotes && toolScopes.includes(GET_CHAT_NOTES_TOOL_NAME) ? [GET_CHAT_NOTES_TOOL_DEFINITION] : []),
    ...(options.todos && toolScopes.includes(TODO_LIST_TOOL_NAME) ? [TODO_LIST_TOOL_DEFINITION] : []),
  ];
}

/** The tools/list rule of the internal endpoint. */
export async function internalToolList(options: McpServiceOptions, verified: VerifiedInternalAccess, capability: InternalMcpCapability) {
  const { permissions, roomHistory, lineSend, lineSendOwnChatFiles, chatFolders, chatFolderScope, forwardToSession, summaryGuideWrite, chatRules, chatNotes, todoTools, replyTools, workerTools, memoryTools, taskCaller, codexAssist, mcpExtensionTools } = verified;
  const allowedTools = (permissions: EffectivePermissions) => MCP_TOOL_DEFINITIONS.filter(
    (definition) => MCP_TOOL_PERMISSIONS[definition.name].some((permission) => permissions[permission] === 'ALLOW')
      && !DISABLED_NOTE_TOOLS.has(definition.name)
      && (options.chatResources || !definition.name.startsWith('list_chat_') && !definition.name.startsWith('get_chat_')));
  // Listing is only a hint of the current permissions; tools/call re-resolves them and is the authority.
  const tools: Array<McpToolDefinition | typeof AGENT_ROOM_HISTORY_TOOL_DEFINITION | typeof REQUEST_PERMISSION_TOOL_DEFINITION
    | (typeof SEND_TOOLS)[number] | (typeof SCHEDULE_TOOLS)[number] | (typeof CHAT_FOLDER_TOOLS)[number] | (typeof OWN_CHAT_FOLDER_TOOLS)[number] | typeof READ_MESSAGE_ATTACHMENT_TOOL_DEFINITION
    | typeof FORWARD_TO_SESSION_TOOL_DEFINITION | typeof GET_SUMMARY_GUIDE_TOOL_DEFINITION | typeof SET_SUMMARY_GUIDE_TOOL_DEFINITION
    | typeof GET_CHAT_RULES_TOOL_DEFINITION | typeof SET_CHAT_RULES_TOOL_DEFINITION | typeof GET_CHAT_NOTES_TOOL_DEFINITION | typeof UPDATE_CHAT_NOTES_TOOL_DEFINITION | (typeof TODO_TOOL_DEFINITIONS)[TodoToolName] | (typeof REPLY_PLAN_TOOL_DEFINITIONS)[number] | (typeof WORKER_TOOL_DEFINITIONS)[number] | (typeof AGENT_MEMORY_TOOL_DEFINITIONS)[number] | (typeof MCP_EXTENSION_TOOL_DEFINITIONS)[number] | (typeof ADMIN_TASK_TOOLS)[number] | (typeof JOB_TASK_TOOLS)[number] | typeof CODEX_ASSIST_TOOL_DEFINITION | typeof DELETE_FILES_TOOL_DEFINITION | typeof SAVE_MESSAGE_ATTACHMENT_TOOL_DEFINITION | typeof MEMBER_SEND_TO_TARGET_TOOL_DEFINITION> = allowedTools(permissions);
  // delete_files and save_message_attachment go only to a job that has a writable folder now; tools/call resolves the folders again.
  if (options.deleteFiles && (await options.deleteFiles.writableFolders(capability.jobId).catch(() => [])).length > 0) tools.push(DELETE_FILES_TOOL_DEFINITION);
  // The call needs the permission to read the messages of the chat, so the offer needs it too.
  if (options.saveAttachments && MCP_TOOL_PERMISSIONS.query_target_messages.some((permission) => permissions[permission] === 'ALLOW')
    && (await options.saveAttachments.writableFolders(capability.jobId).catch(() => [])).length > 0) tools.push(SAVE_MESSAGE_ATTACHMENT_TOOL_DEFINITION);
  // codex_assist goes only to the desktop operator, the Primary Admin and a task run, and only when the bridge can run it.
  if (options.codexAssist && codexAssist === true) tools.push(CODEX_ASSIST_TOOL_DEFINITION);
  // The task tools go only to a principal that may call at least one of them: the admin tools to the admin principals, the job tools to a task job.
  // The MCP extension registration tools go only to the desktop operator and the Primary Admin; tools/call checks the principal again.
  if (options.mcpExtensions && mcpExtensionTools === true) tools.push(...MCP_EXTENSION_TOOL_DEFINITIONS);
  if (options.tasks && taskCaller) tools.push(...(taskCaller.kind === 'admin' ? ADMIN_TASK_TOOLS : JOB_TASK_TOOLS));
  if (forwardToSession === true && options.externalSessions) tools.push(FORWARD_TO_SESSION_TOOL_DEFINITION);
  if (roomHistory) tools.push(AGENT_ROOM_HISTORY_TOOL_DEFINITION);
  if (lineSend && options.lineSend) tools.push(...SEND_TOOLS);
  // A whitelisted member gets send_to_target only (no list_send_targets), and only when a project folder of this chat is readable now.
  else if (lineSendOwnChatFiles === true && options.lineSend
    && ((await options.lineSend.readableProjectFolders?.(capability.jobId).catch(() => [])) ?? []).length > 0) tools.push(MEMBER_SEND_TO_TARGET_TOOL_DEFINITION);
  if (lineSend && options.schedules) tools.push(...SCHEDULE_TOOLS);
  if (chatFolders && options.chatFolders) tools.push(...(chatFolderScope === 'own_chat' ? OWN_CHAT_FOLDER_TOOLS : CHAT_FOLDER_TOOLS));
  if (options.attachments && MCP_TOOL_PERMISSIONS.query_target_messages.some((permission) => permissions[permission] === 'ALLOW')) tools.push(READ_MESSAGE_ATTACHMENT_TOOL_DEFINITION);
  if (options.summaryGuide && MCP_TOOL_PERMISSIONS.query_target_messages.some((permission) => permissions[permission] === 'ALLOW')) tools.push(GET_SUMMARY_GUIDE_TOOL_DEFINITION);
  if (options.summaryGuide && summaryGuideWrite) tools.push(SET_SUMMARY_GUIDE_TOOL_DEFINITION);
  if (options.chatNotes && chatNotes === true) tools.push(GET_CHAT_NOTES_TOOL_DEFINITION, UPDATE_CHAT_NOTES_TOOL_DEFINITION);
  if (options.todos) tools.push(...todoTools.map((name) => TODO_TOOL_DEFINITIONS[name]));
  if (options.replyPlan && replyTools === true) tools.push(...REPLY_PLAN_TOOL_DEFINITIONS);
  if (options.workers && workerTools === true) tools.push(...WORKER_TOOL_DEFINITIONS);
  if (options.agentMemory !== false && memoryTools === true) tools.push(...AGENT_MEMORY_TOOL_DEFINITIONS);
  if (options.chatRules && chatRules === true) tools.push(GET_CHAT_RULES_TOOL_DEFINITION, SET_CHAT_RULES_TOOL_DEFINITION);
  if (capability.approval && options.approvalBroker) tools.push(REQUEST_PERMISSION_TOOL_DEFINITION);
  return tools;
}
