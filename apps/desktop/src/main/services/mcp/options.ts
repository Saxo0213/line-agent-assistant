import type { AgentMcpServerOverview, SafeDiagnostic, SaveMcpServerToolInput, WorkerBinding } from '@line-agent/contracts';
import type { AgentMcpBindOutcome, AgentMcpRequestChat, McpTokenRepository, MessageRepository, TodoRepository, MemoryEmbedder } from '@line-agent/database';
import type { Pool } from 'pg';
import type { InternalMcpObservation } from '../internal-mcp-capabilities.js';
import type { TrashItem, WritableFolder } from '../agent-delete-files.js';
import type { McpReplyPlanAccess } from '../reply-plan-service.js';
import type { AgentApprovalBroker } from '../agent-approval-broker.js';
import type { AttachmentStorageService } from '../attachment-storage-service.js';
import type { ChatRulesService } from '../chat-rules-service.js';
import type { ChatNotesService } from '../chat-notes-service.js';
import type { AgentLineSendHandler } from '../agent-line-send-service.js';
import type { ExternalSessionService } from '../external-session-service.js';
import type { AgentScheduleService } from '../agent-schedule-service.js';
import type { AgentTaskToolStore } from '../agent-task-tools.js';
import type { CodexAssistInput, CodexAssistResult } from '../codex-assist-service.js';
import type { McpChatResourceReader } from '../mcp-chat-resource-reader.js';
import type { MessageAttachmentAccess } from '../mcp-attachment-read.js';

/** The summary rules: the global editable text and the chat rule (`rules/摘要.md`) of one chat. */
export interface McpSummaryGuideAccess {
  /** The global text, plus the chat rule of `chat` when it has one. Null when no text is available. */
  read: (chat: { accountId: string; chatType: string; chatId: string } | null) => Promise<string | null>;
  write: (text: string) => Promise<'saved' | 'invalid' | 'io'>;
  reset: () => Promise<boolean>;
}

/** The Agent rules of the chat of the job. It is the part of ChatRulesService that the tools use. */
export type McpChatRulesAccess = Pick<ChatRulesService, 'read' | 'change'>;

/** The work notes of a chat. It is the part of ChatNotesService that the tools use. */
export type McpChatNotesAccess = Pick<ChatNotesService, 'read' | 'write'>;

/** The group todo list (docs/design/group-todos.md). It is the part of TodoRepository that the tools use. */
export type McpTodoAccess = Pick<TodoRepository, 'list' | 'add' | 'update'>;


/** The worker service behind start_worker, list_workers and stop_worker (AgentWorkerService satisfies it). */
export interface McpWorkerAccess {
  start(parentJobId: string, title: string, task: string): Promise<{ ok: true; workerId: string } | { ok: false; code: string }>;
  list(chat: { accountId: string; chatType: 'direct' | 'group' | 'room'; chatId: string }): Promise<Array<{ workerId: string; title: string; status: string;
    createdAt: Date; startedAt: Date | null; endedAt: Date | null }>>;
  stop(chat: { accountId: string; chatType: 'direct' | 'group' | 'room'; chatId: string }, workerId: string): Promise<{ ok: true; workerId: string; status: string } | { ok: false; code: string }>;
}

/** The MCP server registration behind list_mcp_servers, save_mcp_server, delete_mcp_server and set_mcp_server_enabled (AgentMcpRegistrationService satisfies it). */
export interface McpExtensionAccess {
  list(): Promise<AgentMcpServerOverview[]>;
  /** Saves the server disabled and waiting for confirmation, binds the request chat, and sends the notice to the Primary Admin. Throws AgentExtensionsError for a refused save. `notified` is true when the notice was sent. */
  save(input: SaveMcpServerToolInput, actor: string, chat: AgentMcpRequestChat | null):
    Promise<{ server: AgentMcpServerOverview; created: boolean; binding: AgentMcpBindOutcome; notified: boolean }>;
  /** Deletes the server. Returns false when no server has this name. */
  delete(name: string, actor: string, chat: AgentMcpRequestChat | null): Promise<boolean>;
  /** Disables always; enables only a confirmed server (AgentExtensionsError AWAITING_CONFIRMATION otherwise, NOT_FOUND when the name is unknown). */
  setEnabled(name: string, enabled: boolean, actor: string, chat: AgentMcpRequestChat | null): Promise<AgentMcpServerOverview>;
}

/** Memory tools: `false` never offers them. An object sets the options; the tools are offered to a job that has a principal. */
export type McpAgentMemoryOptions = false | {
  /** The Dice threshold of the duplicate check of save_memory. Absent means the default of the database package. */
  duplicateThreshold?: () => number | undefined | Promise<number | undefined>;
  /** The cosine threshold of search_memory, read at each call. Absent or undefined: the default of the database package. */
  vectorMinMargin?: () => number | undefined | Promise<number | undefined>;
  /** The local embedder of the app. Absent: save_memory and search_memory use the word similarity only. */
  embedder?: MemoryEmbedder;
  /**
   * checkpoint_session: sets the checkpoint flag of the live resident process of the job and checks the guards (Turn count, cooldown, live
   * process). Absent: the tool refuses with `no_resident`. The result is the refusal (a real code and a message) or `ok`.
   */
  checkpoint?: (jobId: string) => Promise<{ ok: true } | { ok: false; code: 'no_resident' | 'too_few_turns' | 'cooldown'; message: string }>;
};
/** The download folder operations McpService needs; AttachmentStorageService provides them. */
export type AgentChatFolderHandler = Pick<AttachmentStorageService, 'getStatus' | 'addFolder' | 'addSubfolder' | 'setDefaultFolder' | 'removeFolder' | 'setFolderDescription'>
  & { readonly fixedLocation: string };

/** The schedule operations McpService needs; AgentScheduleService provides them. */
export type AgentScheduleToolHandler = Pick<AgentScheduleService, 'list' | 'create' | 'update' | 'delete' | 'primaryAdminChat'>
  & Partial<Pick<AgentScheduleService, 'listExternal' | 'createExternal' | 'updateExternal' | 'deleteExternal'>>;

export interface McpServiceOptions {
  onDiagnostic?: (diagnostic: SafeDiagnostic, identity?: import('@line-agent/contracts').DiagnosticIdentity) => void;
  pool: Pool;
  tokens: McpTokenRepository;
  messages: MessageRepository;
  maxConcurrentRequests?: number;
  rateLimitPerMinute?: number;
  /** Maximum simultaneously valid built-in Agent capabilities (the Agent active-job bound). */
  maxInternalCapabilities?: number;
  /** Authenticated, authorized handshake observations on an internal capability. */
  onInternalObservation?: (jobId: string, observation: InternalMcpObservation) => void;
  /** Called with +1 before and -1 after every tools/call of a job capability. A throw is ignored. */
  onInternalToolActivity?: (jobId: string, delta: 1 | -1) => void;
  /** Main approval broker behind the internal `request_permission` prompt tool; absent means it is never offered. */
  approvalBroker?: Pick<AgentApprovalBroker, 'request'>;
  /** Agent LINE send behind list_send_targets / send_to_target; absent means the tools are never offered. */
  lineSend?: AgentLineSendHandler;
  /** Sessions and Primary Admin replies behind wait_for_admin_reply, list_admin_replies, close_session and the external read_message_attachment. */
  externalSessions?: Pick<ExternalSessionService, 'authorize' | 'run' | 'authorizeAttachment' | 'forward' | 'notifyReply'>;
  /** Folder where an external read_message_attachment makes its copy (the configured Agent workspace). */
  externalAttachmentWorkspace?: () => Promise<string | null>;
  /** Scheduled Agent triggers behind list/create/update/delete_schedule; absent means the tools are never offered. */
  schedules?: AgentScheduleToolHandler;
  /** The Agent tasks behind the task_* tools; absent means the tools are never offered. */
  tasks?: AgentTaskToolStore;
  /** The MCP server registration behind the four MCP extension tools; absent means the tools are never offered. */
  mcpExtensions?: McpExtensionAccess;
  /** The Codex CLI behind codex_assist; absent means the tool is never offered. */
  codexAssist?: { run(input: CodexAssistInput): Promise<CodexAssistResult> };
  /** Download folders behind list/add/set/remove_chat_download_folder(s); absent means the tools are never offered. */
  chatFolders?: AgentChatFolderHandler;
  /**
   * The files tool delete_files. `writableFolders` returns the folders that the job may write now (read again for every list and every call);
   * `trash` moves a file to the Recycle Bin. Absent means the tool is never offered.
   */
  deleteFiles?: { writableFolders(jobId: string): Promise<WritableFolder[]>; trash: TrashItem };
  /**
   * The files tool save_message_attachment. `writableFolders` is the same set that delete_files uses (read again for every list and every call);
   * `resolveReadyPath` is the only source of the stored file path of an attachment. Absent means the tool is never offered.
   */
  saveAttachments?: { writableFolders(jobId: string): Promise<WritableFolder[]>; resolveReadyPath(attachmentId: string): Promise<string | null> };
  /** Clock for schedule conveniences such as once.inMinutes (tests). */
  now?: () => Date;
  chatResources?: McpChatResourceReader;
  /** Local file access behind read_message_attachment; absent means the tool is never offered. */
  /** The prepared run directory and file-read grant of a running Agent job (late wiring to the Agent service). */
  jobFileAccess?: (jobId: string) => { workspacePath: string; fileRead: boolean } | null;
  attachments?: Pick<MessageAttachmentAccess, 'recoverFromLocalDownloads' | 'resolveReadyPath' | 'downloadById' | 'registerDownloadWait' | 'settleMissingReady'>;
  /** The summary rules behind get_summary_guide and set_summary_guide; absent means the tools are never offered. */
  summaryGuide?: McpSummaryGuideAccess;
  /** The chat rules behind get_chat_rules and set_chat_rules; absent means the tools are never offered. */
  chatRules?: McpChatRulesAccess;
  /** The chat work notes behind get_chat_notes and update_chat_notes; absent means the tools are never offered. */
  chatNotes?: McpChatNotesAccess;
  /** The group todo list behind todo_list, todo_add and todo_update; absent means the tools are never offered. */
  todos?: McpTodoAccess;
  /** The reply plan behind reply_plan, reply_item and reply_item_skip; absent means the tools are never offered. */
  replyPlan?: McpReplyPlanAccess;
  /** The workers behind start_worker, list_workers and stop_worker; absent means the tools are never offered. */
  workers?: McpWorkerAccess;
  /** The memory, skill and Dialogue State tools. Absent means on with the default options; `false` means they are never offered. */
  agentMemory?: McpAgentMemoryOptions;
  /** Returns the current authenticated LOGIN binding; archive queries fail closed when absent. */
  getLiveLoginBinding?: (accountId: string) => Promise<WorkerBinding | null>;
}
