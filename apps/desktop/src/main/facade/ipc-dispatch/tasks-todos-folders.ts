import { ChatNotesError, TodoError } from '@line-agent/database';
import type { AccountRepository, AgentPermissionRepository, AgentTaskRepository, TodoRepository } from '@line-agent/database';
import type { IpcRequest, IpcResult } from '@line-agent/contracts';
import type { ChatNotesService } from '../../services/chat-notes-service.js';
import type { ChatFolderService } from '../../services/chat-folders.js';
import type { ProjectFolderService } from '../../services/project-folder-service.js';
import type { AttachmentStorageService, FolderActionResult } from '../../services/attachment-storage-service.js';

const TASKS_TODOS_FOLDERS_REQUEST_TYPE_LIST = [
  'setAgentFolderLink', 'createChatFolder', 'openChatFolder',
  'getChatWorkNotes', 'getChatWorkNoteVersion', 'saveChatWorkNote',
  'listAgentTasks', 'getAgentTask',
  'listTodos', 'addTodo', 'updateTodo', 'setTodoPinned', 'getTodoOpenCount', 'getTodoAutoCapture', 'setTodoAutoCapture',
  'listChatExtraFolders', 'addChatExtraFolder', 'removeChatExtraFolder', 'setDefaultChatExtraFolder',
  'setChatExtraFolderDescription', 'retryChatExtraFolders', 'openChatExtraFolder',
  'listProjectFolders', 'chooseProjectFolder', 'bindProjectFolder', 'unbindProjectFolder',
] as const;

/** The request types that the tasks, todos and folders handler serves. */
export const TASKS_TODOS_FOLDERS_REQUEST_TYPES: ReadonlySet<string> = new Set<string>(TASKS_TODOS_FOLDERS_REQUEST_TYPE_LIST);

export type TasksTodosFoldersRequest = Extract<IpcRequest, { type: typeof TASKS_TODOS_FOLDERS_REQUEST_TYPE_LIST[number] }>;

export function isTasksTodosFoldersRequest(request: IpcRequest): request is TasksTodosFoldersRequest {
  return TASKS_TODOS_FOLDERS_REQUEST_TYPES.has(request.type);
}

/** The values that the tasks, todos and folders handler reads. */
export interface TasksTodosFoldersDispatchDeps {
  permissionRepository: Pick<AgentPermissionRepository, 'setFolderLink' | 'getChatFolder'>;
  chatFolders: Pick<ChatFolderService, 'resolve' | 'stats'>;
  chatNotes: Pick<ChatNotesService, 'view' | 'version' | 'write'>;
  agentTaskView: Pick<AgentTaskRepository, 'listTasks' | 'getTaskByNumber' | 'listNotes' | 'openAsks' | 'listTriggers' | 'listRecentEvents'>;
  todoRepository: Pick<TodoRepository, 'page' | 'add' | 'update' | 'setPinned' | 'openCount' | 'getAutoCapture' | 'setAutoCapture'>;
  attachmentStorageService: Pick<AttachmentStorageService, 'getStatus' | 'retryFailed' | 'removeFolder' | 'setDefaultFolder' | 'setFolderDescription' | 'addFolder' | 'getFolderRoot'>;
  /** A getter: the service is set after the facade is built. */
  projectFolders: () => ProjectFolderService | undefined;
  accounts: Pick<AccountRepository, 'getAccount'>;
  /** The facade options object. Each member is called as a method of this object, as before. */
  options: {
    openAttachmentPath?: (file: string) => Promise<string>;
    openFolderPath?: (folder: string) => Promise<string>;
    chooseProjectFolder?: () => Promise<string | null>;
    chooseChatExtraFolder?: () => Promise<string | null>;
  };
  failure: (requestId: string, code: string, message: string) => IpcResult;
}

/** Serve one tasks, todos or folders request. An error goes to the caller, which maps it. */
export async function handleTasksTodosFoldersRequest(request: TasksTodosFoldersRequest, deps: TasksTodosFoldersDispatchDeps): Promise<IpcResult> {
  const { permissionRepository, chatFolders, chatNotes, agentTaskView, todoRepository, attachmentStorageService, accounts, options, failure } = deps;
  const requestId = request.requestId;
  if (request.type === 'setAgentFolderLink') {
    const { requestId: _requestId, type: _type, ...input } = request;
    return { type: request.type, requestId, ok: true, version: await permissionRepository.setFolderLink(input, 'operator') };
  }
  if (request.type === 'createChatFolder') {
    const { folder, path } = await chatFolders.resolve(request.accountId, request.chatType, request.chatId, 'operator');
    const usage = await chatFolders.stats(path);
    return { type: request.type, requestId, ok: true, folder: { folderId: folder.folderId, chatType: folder.chatType,
      chatId: folder.chatId, title: folder.title, fileCount: usage.fileCount, bytes: usage.bytes } };
  }
  if (request.type === 'openChatFolder') {
    const row = await permissionRepository.getChatFolder(request.folderId);
    if (!row) return failure(requestId, 'CHAT_FOLDER_NOT_FOUND', '找不到這個資料夾。');
    const { path } = await chatFolders.resolve(row.accountId, row.chatType, row.chatId, 'operator');
    const open = options.openFolderPath ?? options.openAttachmentPath;
    return { type: request.type, requestId, ok: true, opened: open ? (await open(path)) === '' : false };
  }
  if (request.type === 'getChatWorkNotes') {
    const chat = { accountId: request.accountId, chatType: request.chatType, chatId: request.chatId };
    return { type: request.type, requestId, ok: true, view: await chatNotes.view(chat) };
  }
  if (request.type === 'getChatWorkNoteVersion') {
    const found = await chatNotes.version({ accountId: request.accountId, chatType: request.chatType, chatId: request.chatId }, request.version);
    if (!found) return failure(requestId, 'CHAT_NOTE_VERSION_NOT_FOUND', '找不到這個版本。');
    return { type: request.type, requestId, ok: true, version: found };
  }
  if (request.type === 'saveChatWorkNote') {
    const chat = { accountId: request.accountId, chatType: request.chatType, chatId: request.chatId };
    try {
      const written = await chatNotes.write(chat, { text: request.text, baseVersion: request.baseVersion, author: 'admin' });
      const view = await chatNotes.view(chat);
      return { type: request.type, requestId, ok: true, result: { status: written.status, view } };
    } catch (error) {
      if (error instanceof ChatNotesError) {
        return error.code === 'TOO_LARGE' ? failure(requestId, 'CHAT_NOTE_TOO_LARGE', '筆記超過 8 KB。') : failure(requestId, 'CHAT_NOTE_NO_FOLDER', '這個聊天室不能有筆記。');
      }
      throw error;
    }
  }
  // Agent tasks (the 任務 page). Read only; local data only: no request reaches LINE.
  if (request.type === 'listAgentTasks') {
    const result = await agentTaskView.listTasks({ status: request.status, ...(request.cursor !== undefined ? { cursor: request.cursor } : {}) });
    return { type: request.type, requestId, ok: true, result };
  }
  if (request.type === 'getAgentTask') {
    const task = await agentTaskView.getTaskByNumber(request.taskNumber);
    if (!task) return { type: request.type, requestId, ok: true, detail: null };
    const [notes, openAsks, triggers, events] = await Promise.all([
      agentTaskView.listNotes(task.taskId), agentTaskView.openAsks(task.taskId), agentTaskView.listTriggers(task.taskId), agentTaskView.listRecentEvents(task.taskId, 100),
    ]);
    return { type: request.type, requestId, ok: true, detail: { task, notes, openAsks, triggers, events } };
  }
  // Group todo list (the 待辦 page). Local data only: no request reaches LINE.
  if (request.type === 'listTodos') {
    const { type: _type, requestId: _requestId, ...filter } = request;
    return { type: request.type, requestId, ok: true, page: await todoRepository.page(filter) };
  }
  if (request.type === 'addTodo') {
    try {
      const added = await todoRepository.add({ chat: request.chat, text: request.text, source: 'admin' });
      return { type: request.type, requestId, ok: true, created: added.created, todo: added.todo };
    } catch (error) {
      if (error instanceof TodoError) return failure(requestId, 'TODO_NO_CHAT', '找不到這個群組或聊天室。');
      throw error;
    }
  }
  if (request.type === 'updateTodo') {
    try {
      return { type: request.type, requestId, ok: true, todo: await todoRepository.update(request.todoId, request.status) };
    } catch (error) {
      if (error instanceof TodoError) {
        return error.code === 'PINNED' ? failure(requestId, 'TODO_PINNED', '這筆待辦已釘選，請先取消釘選，或改為完成。') : failure(requestId, 'TODO_NOT_FOUND', '找不到這筆待辦。');
      }
      throw error;
    }
  }
  if (request.type === 'setTodoPinned') {
    try {
      return { type: request.type, requestId, ok: true, todo: await todoRepository.setPinned(request.todoId, request.pinned) };
    } catch (error) {
      if (error instanceof TodoError) return failure(requestId, 'TODO_NOT_FOUND', '找不到這筆待辦，或它已不是未完成。');
      throw error;
    }
  }
  if (request.type === 'getTodoOpenCount') return { type: request.type, requestId, ok: true, count: await todoRepository.openCount() };
  if (request.type === 'getTodoAutoCapture') return { type: request.type, requestId, ok: true, enabled: await todoRepository.getAutoCapture() };
  if (request.type === 'setTodoAutoCapture') {
    await todoRepository.setAutoCapture(request.enabled);
    return { type: request.type, requestId, ok: true, enabled: request.enabled };
  }
  if (request.type === 'listChatExtraFolders' || request.type === 'addChatExtraFolder' || request.type === 'removeChatExtraFolder'
    || request.type === 'setDefaultChatExtraFolder' || request.type === 'setChatExtraFolderDescription' || request.type === 'retryChatExtraFolders'
    || request.type === 'openChatExtraFolder') {
    // The extra folders of one chat. The fixed attachment location never changes; a change here only adds or removes a copy target.
    const key = { accountId: request.accountId, chatType: request.chatType, chatId: request.chatId };
    const folderResult = (result: FolderActionResult) => result.ok ? { ok: true as const } : { ok: false as const, code: result.code };
    if (request.type === 'listChatExtraFolders') return { type: request.type, requestId, ok: true, status: await attachmentStorageService.getStatus(key) };
    if (request.type === 'retryChatExtraFolders') return { type: request.type, requestId, ok: true, count: await attachmentStorageService.retryFailed(key) };
    if (request.type === 'removeChatExtraFolder') return { type: request.type, requestId, ok: true, result: folderResult(await attachmentStorageService.removeFolder(key, request.folderId)) };
    if (request.type === 'setDefaultChatExtraFolder') {
      if (!options.chooseChatExtraFolder) return failure(requestId, 'CHAT_EXTRA_FOLDER_PICKER_UNAVAILABLE', '此環境無法開啟資料夾選擇視窗。');
      const chosen = await options.chooseChatExtraFolder();
      return { type: request.type, requestId, ok: true, result: chosen === null ? null : folderResult(await attachmentStorageService.setDefaultFolder(key, chosen)) };
    }
    if (request.type === 'setChatExtraFolderDescription') return { type: request.type, requestId, ok: true, result: folderResult(await attachmentStorageService.setFolderDescription(key, request.folderId, request.description)) };
    if (request.type === 'addChatExtraFolder') {
      if (!options.chooseChatExtraFolder) return failure(requestId, 'CHAT_EXTRA_FOLDER_PICKER_UNAVAILABLE', '此環境無法開啟資料夾選擇視窗。');
      const chosen = await options.chooseChatExtraFolder();
      return { type: request.type, requestId, ok: true, result: chosen === null ? null : folderResult(await attachmentStorageService.addFolder(key, chosen)) };
    }
    const open = options.openFolderPath ?? options.openAttachmentPath;
    const root = await attachmentStorageService.getFolderRoot(key, request.folderId);
    return { type: request.type, requestId, ok: true, opened: open && root ? (await open(root)) === '' : false };
  }
  if (request.type === 'listProjectFolders' || request.type === 'chooseProjectFolder' || request.type === 'bindProjectFolder' || request.type === 'unbindProjectFolder') {
    // Settings → 資料夾 (local operator UI only). A change writes the row and the audit row; it never sends a LINE message.
    if (request.type === 'chooseProjectFolder') {
      if (!options.chooseProjectFolder) return failure(requestId, 'PROJECT_FOLDER_PICKER_UNAVAILABLE', '此環境無法開啟資料夾選擇視窗。');
      return { type: request.type, requestId, ok: true, path: await options.chooseProjectFolder() };
    }
    const projectFolders = deps.projectFolders();
    if (!projectFolders || (await accounts.getAccount(request.accountId))?.productRole !== 'AGENT') {
      return failure(requestId, 'PROJECT_FOLDER_ACCOUNT_INVALID', '專案資料夾只能設定在已連線的 Agent 帳號上。');
    }
    const key = { accountId: request.accountId, chatType: request.chatType, chatId: request.chatId };
    if (request.type === 'listProjectFolders') return { type: request.type, requestId, ok: true, folders: await projectFolders.listFolders(key) };
    if (request.type === 'bindProjectFolder') {
      const bound = await projectFolders.bindFromSettings(key, request.path, request.mode);
      return { type: request.type, requestId, ok: true, status: bound.status, folder: bound.folder };
    }
    return { type: request.type, requestId, ok: true, removed: await projectFolders.unbindFromSettings(key, request.path) };
  }
  // The guard makes this line unreachable.
  throw new Error('Unreachable: unknown tasks, todos or folders request type');
}
