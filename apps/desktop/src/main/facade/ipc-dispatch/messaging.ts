import { randomUUID } from 'node:crypto';
import type { AccountRepository, MessageRepository, SettingsRepository } from '@line-agent/database';
import { memberCardAddable } from '@line-agent/database';
import { diagnosticFailure, isLineServerErrorCode, isLocalAgentRoom, lineResultErrorMessage } from '@line-agent/contracts';
import type { ContactRelation, IpcRequest, IpcResult, LineServerErrorCode, LineWorkerCommand, LineWorkerEvent, WorkerBinding } from '@line-agent/contracts';
import type { AccountSupervisor, LineService } from '../../services/line-service.js';
import type { AttachmentService } from '../../services/attachment-service.js';
import { AUDIT_ERROR_CODES } from '../../services/operational-audit.js';
import type { AuditErrorCode, OperationalAudit } from '../../services/operational-audit.js';
import { ManualMediaError, stageManualMedia } from '../../services/manual-media-staging.js';
import { ManualSendNotStartedError } from '../../services/manual-send-errors.js';
import { gatewayFault, recordSendFault, workerFault } from '../../services/send-failure.js';
import { pickWorkerBinding } from '../../worker-binding-fields.js';
import type { createCoalescedSnapshotPublisher } from '../../domain-event-publisher.js';

const MESSAGING_REQUEST_TYPE_LIST = [
  'sendText', 'replyText', 'reactMessage', 'setLineAddFriendBasis', 'addFriendFromChat',
  'readChatMemberCard', 'sendManualMedia', 'unsendMessage',
] as const;

/** The request types that the messaging handler serves. */
export const MESSAGING_REQUEST_TYPES: ReadonlySet<string> = new Set<string>(MESSAGING_REQUEST_TYPE_LIST);

export type MessagingRequest = Extract<IpcRequest, { type: typeof MESSAGING_REQUEST_TYPE_LIST[number] }>;

export function isMessagingRequest(request: IpcRequest): request is MessagingRequest {
  return MESSAGING_REQUEST_TYPES.has(request.type);
}

type Bound = WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' };
type SendResult = Extract<LineWorkerEvent, { type: 'sendResult' }>;
type SendMediaRequest = Pick<Extract<LineWorkerCommand, { type: 'sendMedia' }>,
  'accountId' | 'workerInstanceId' | 'controlEpoch' | 'chatType' | 'chatId' | 'requestId' | 'kind' | 'filePath' | 'fileName' | 'sizeBytes' | 'sha256' | 'manualSend'>;

/** The values that the messaging handler reads. */
export interface MessagingDispatchDeps {
  /** The abort signal of the request. */
  signal: AbortSignal | undefined;
  /** A getter: the publisher is set after the facade is built. */
  publishSnapshot: () => ReturnType<typeof createCoalescedSnapshotPublisher>;
  /** A getter: the service is set after the facade is built. */
  lineService: () => Pick<LineService, 'isAuthenticatedReady' | 'reactToMessage'>;
  /** A getter: the service is set after the facade is built. */
  attachmentService: () => Pick<AttachmentService, 'storeSentMedia'>;
  supervisor: Pick<AccountSupervisor, 'runLifecycle'>;
  accounts: Pick<AccountRepository, 'getAccount'>;
  messages: Pick<MessageRepository, 'getContactRelation' | 'getChatCanAddMemberAsFriend' | 'getMessage' | 'recordManualUnsend' | 'getAgentSendTarget'>;
  settings: Pick<SettingsRepository, 'setLineAddFriendBasis' | 'getLineAddFriendBasis'>;
  /** The holder of the runtime settings. Only the write that the handler uses. */
  runtimeSettings: { set(key: 'addFriendBasisEnabled', value: boolean): void };
  canWriteLine: (accountId: string) => Promise<boolean>;
  /** The Square member MID (p...) of this account in a community chat, or null. A community message is own when its sender is this MID. */
  communityOwnMember?: (accountId: string, chatId: string) => Promise<string | null>;
  storeContactRelation: (accountId: string, mid: string, relation: ContactRelation,
    ipcAction: 'addFriendFromChat' | 'readChatMemberCard', requestId: string) => Promise<void>;
  /** The facade options object. Each member is called as a method of this object, as before. */
  options: {
    audit?: Pick<OperationalAudit, 'failure' | 'observed'>;
    workers: {
      binding(accountId: string): Promise<Bound | null>;
      isCurrentManualSendBinding(binding: WorkerBinding): boolean;
      sendManual(command: Extract<LineWorkerCommand, { type: 'sendText' }>, signal?: AbortSignal): Promise<SendResult>;
      sendMedia?(command: SendMediaRequest, signal?: AbortSignal): Promise<SendResult>;
      unsend?(command: Extract<LineWorkerCommand, { type: 'unsendMessage' }>, signal?: AbortSignal): Promise<Extract<LineWorkerEvent, { type: 'unsendResult' }>>;
      readContactRelation?(command: Extract<LineWorkerCommand, { type: 'readContactRelation' }>): Promise<Extract<LineWorkerEvent, { type: 'contactRelationResult' }>>;
      addFriendByBasis?(command: Extract<LineWorkerCommand, { type: 'addFriendByBasis' }>): Promise<Extract<LineWorkerEvent, { type: 'addFriendResult' }>>;
    };
  };
  accepted: (requestId: string) => IpcResult;
  failure: (requestId: string, code: string, message: string, retryable?: boolean, serverErrorCode?: LineServerErrorCode) => IpcResult;
}

const USER_MID_PATTERN = /^u[0-9a-f]{32}$/;
/** The codes that a refused manual send target returns as the IPC error code (the renderer has text for both). */
const TARGET_REFUSAL_CODES: ReadonlySet<string> = new Set(['not_friend', 'send_target_invalid']);

/**
 * A manual send goes only to a chat that has a conversation row, or to a direct user MID that is a friend of the account.
 * A direct user MID that is neither gets `not_friend`; every other target without a row gets `send_target_invalid`.
 */
async function manualTargetRefusal(messages: Pick<MessageRepository, 'getAgentSendTarget'>,
  key: { accountId: string; chatType: string; chatId: string }): Promise<{ code: string; message: string } | null> {
  if (await messages.getAgentSendTarget(key.accountId, key.chatType, key.chatId)) return null;
  return key.chatType === 'direct' && USER_MID_PATTERN.test(key.chatId)
    ? { code: 'not_friend', message: 'This user is not a friend of the account, so the message was not sent.' }
    : { code: 'send_target_invalid', message: 'This chat does not exist, so the message was not sent.' };
}

/** Serve one messaging request. An error goes to the caller, which maps it. */
export async function handleMessagingRequest(request: MessagingRequest, deps: MessagingDispatchDeps): Promise<IpcResult> {
  const { signal, publishSnapshot, lineService, attachmentService, supervisor, accounts, messages, settings, runtimeSettings,
    canWriteLine, storeContactRelation, options, accepted, failure } = deps;
  const requestId = request.requestId;
  if (request.type === 'sendText' || request.type === 'replyText') {
    let sendResult: Promise<SendResult> | undefined;
    const admissionFailure = await supervisor.runLifecycle(async () => {
      if (!await canWriteLine(request.accountId)) return { code: 'EXTERNAL_MONITOR_READ_ONLY', message: 'External monitoring is read-only.' };
      if (isLocalAgentRoom(request)) return { code: 'LOCAL_ROUTE_DENIED', message: 'Agent 室是本機對話，不會傳送到 LINE。' };
      const account = await accounts.getAccount(request.accountId);
      if (!account?.ownMid || (account.productRole !== 'AGENT' && account.productRole !== 'PRIMARY_ADMIN') || account.mode === 'PAUSED') {
        return { code: 'ACCOUNT_NOT_READY', message: 'LINE account is not ready for manual sending.' };
      }
      const binding = await options.workers.binding(request.accountId);
      if (!binding || binding.mode === 'PAUSED' || !options.workers.isCurrentManualSendBinding(binding)) {
        return { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE worker is not ready for manual sending.' };
      }
      if (!lineService().isAuthenticatedReady(binding)) {
        return { code: 'ACCOUNT_NOT_READY', message: 'LINE account has not completed native login and connection readiness.' };
      }
      // The target must have a conversation row or be a friend (a direct user MID). Nothing is queued otherwise.
      const refusal = await manualTargetRefusal(messages, request);
      if (refusal) return refusal;
      // Queue the send while lifecycle transitions are serialized, then
      // await its physical outcome after releasing the lifecycle lane.
      sendResult = options.workers.sendManual({ type: 'sendText', ...binding, accountId: request.accountId,
        chatType: request.chatType, chatId: request.chatId, requestId: request.requestId, text: request.text,
        replyToMessageId: request.type === 'replyText' ? request.replyToMessageId : null,
        ...(request.mentions?.length ? { mentions: request.mentions } : {}) });
      return null;
    });
    if (admissionFailure) return failure(request.requestId, TARGET_REFUSAL_CODES.has(admissionFailure.code) ? admissionFailure.code : 'LINE_SEND_NOT_STARTED', admissionFailure.message);
    if (!sendResult) return failure(request.requestId, 'LINE_SEND_NOT_STARTED', 'LINE account is not ready for manual sending.');
    const result = await sendResult;
    if (result.status === 'sent') return accepted(request.requestId);
    // A LINE server code is audited by recordKnownServerResult; every other worker code is audited here.
    if (!isLineServerErrorCode(result.error)) recordSendFault(options.audit, { accountId: request.accountId, requestId: request.requestId,
      operation: 'manualSendText' }, workerFault(result, result.status === 'failed' ? 'failed' : 'unknown'));
    return result.status === 'failed'
      ? failure(request.requestId, 'LINE_SEND_NOT_STARTED', lineResultErrorMessage(result.error, 'LINE message was not sent.'), false,
        isLineServerErrorCode(result.error) ? result.error : undefined)
      : failure(request.requestId, 'LINE_SEND_OUTCOME_UNKNOWN', 'LINE send outcome is unknown.');
  }
  if (request.type === 'reactMessage') {
    // A manual reaction has the same admission checks as a manual send, and the account must be in ACTIVE_CONTROL.
    const admissionFailure = await supervisor.runLifecycle(async () => {
      if (!await canWriteLine(request.accountId)) return { code: 'EXTERNAL_MONITOR_READ_ONLY', message: 'External monitoring is read-only.' };
      if (isLocalAgentRoom(request)) return { code: 'LOCAL_ROUTE_DENIED', message: 'Agent 室是本機對話，不會傳送到 LINE。' };
      const account = await accounts.getAccount(request.accountId);
      if (!account?.ownMid || (account.productRole !== 'AGENT' && account.productRole !== 'PRIMARY_ADMIN') || account.mode !== 'ACTIVE_CONTROL') {
        return { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE account is not ready for reactions.' };
      }
      const binding = await options.workers.binding(request.accountId);
      if (!binding || binding.mode !== 'ACTIVE_CONTROL' || !options.workers.isCurrentManualSendBinding(binding)) {
        return { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE worker is not ready for reactions.' };
      }
      if (!lineService().isAuthenticatedReady(binding)) return { code: 'ACCOUNT_NOT_READY', message: 'LINE account has not completed native login and connection readiness.' };
      await lineService().reactToMessage({ accountId: request.accountId, chatType: request.chatType, chatId: request.chatId }, request.messageId, request.reaction);
      return null;
    }).catch((error: unknown) => {
      options.audit?.failure({ ...diagnosticFailure('reactMessage', 'execute', error), ipcAction: request.type }, { accountId: request.accountId, requestId: request.requestId });
      return { code: 'LINE_REACTION_FAILED', message: 'The LINE reaction could not be sent.' };
    });
    if (admissionFailure) return failure(request.requestId, admissionFailure.code, admissionFailure.message);
    return accepted(request.requestId);
  }
  if (request.type === 'setLineAddFriendBasis') {
    await settings.setLineAddFriendBasis(request.enabled);
    runtimeSettings.set('addFriendBasisEnabled', request.enabled);
    await publishSnapshot()().catch(() => undefined);
    return accepted(request.requestId);
  }
  if (request.type === 'addFriendFromChat') {
    // The audit row holds the status and the code only. A LINE server code is kept; a local code that the audit table does not list
    // is written as SIDE_EFFECT_DENIED and the real code stays in the diagnostic detail.
    const auditAttempt = (status: 'added' | 'failed' | 'unknown', error: string | null, stage: 'admission' | 'response') => {
      const errorCode: AuditErrorCode | undefined = error === null ? undefined
        : AUDIT_ERROR_CODES.includes(error as AuditErrorCode) && error !== 'UNKNOWN' ? error as AuditErrorCode
          : error === 'ADD_FRIEND_DISABLED' || error === 'BASIS_NOT_VERIFIED' ? 'SIDE_EFFECT_DENIED' : 'FRIEND_ADD_FAILED';
      try {
        options.audit?.observed('friend_add_attempt', { initiator: 'user', accountId: request.accountId, requestId: request.requestId,
          resultCode: status === 'added' ? 'add_added' : status === 'unknown' ? 'add_unknown' : 'add_failed',
          ...(errorCode ? { errorCode, diagnostic: { operation: 'ipc' as const, stage, ipcAction: request.type,
            category: status === 'unknown' ? 'outcome_unknown' as const : errorCode === 'SIDE_EFFECT_DENIED' ? 'denied' as const : 'unknown' as const,
            recovery: status === 'unknown' ? 'inspect_outcome' as const : 'none' as const,
            ...(/^[A-Za-z0-9_.:-]{1,160}$/.test(error ?? '') ? { detail: `code:${error}` } : {}) } } : {}) });
      } catch { /* The audit never changes the add-friend result. */ }
    };
    const deny = (code: string, message: string): IpcResult => {
      auditAttempt('failed', code, 'admission');
      return failure(request.requestId, code, message);
    };
    if (!await settings.getLineAddFriendBasis().catch(() => false)) return deny('ADD_FRIEND_DISABLED', '尚未開啟「由聊天室加好友」。');
    type AddFriendRun = { value: Extract<LineWorkerEvent, { type: 'addFriendResult' }> } | { error: unknown };
    let addRun: Promise<AddFriendRun> | undefined;
    let addBinding: Bound | undefined;
    const admissionFailure = await supervisor.runLifecycle(async () => {
      const account = await accounts.getAccount(request.accountId);
      // Only the Agent account adds friends. The Primary Admin is refused.
      if (account?.productRole !== 'AGENT') return { code: 'SIDE_EFFECT_DENIED', message: '只有 Agent 帳號可以加好友。' };
      if (!account.ownMid || account.mode !== 'ACTIVE_CONTROL') return { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE 帳號尚未啟用。' };
      if (!await canWriteLine(request.accountId)) return { code: 'EXTERNAL_MONITOR_READ_ONLY', message: 'External monitoring is read-only.' };
      const binding = await options.workers.binding(request.accountId);
      if (!binding || binding.mode !== 'ACTIVE_CONTROL' || !options.workers.isCurrentManualSendBinding(binding)) {
        return { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE worker 尚未就緒。' };
      }
      if (!lineService().isAuthenticatedReady(binding)) return { code: 'ACCOUNT_NOT_READY', message: 'LINE 帳號尚未完成登入與連線。' };
      // Main chooses the basis from the chat. The renderer sends neither a basis nor a ticket.
      const basis = request.chatType === 'group' || request.chatType === 'room' ? { kind: 'sharedChat' as const, chatMid: request.chatId }
        : request.chatType === 'direct' && request.targetMid === request.chatId ? { kind: 'reciprocal' as const } : null;
      if (!basis) return { code: 'SIDE_EFFECT_DENIED', message: '這個聊天室無法用來加好友。' };
      if (!options.workers.addFriendByBasis) return { code: 'LINE_ADD_FRIEND_UNAVAILABLE', message: '目前無法加好友。' };
      addBinding = binding;
      addRun = options.workers.addFriendByBasis({ type: 'addFriendByBasis', ...pickWorkerBinding(binding), requestId: randomUUID(),
        targetMid: request.targetMid, basis, enabled: true }).then((value): AddFriendRun => ({ value }), (error: unknown): AddFriendRun => ({ error }));
      return null;
    });
    if (admissionFailure) return deny(admissionFailure.code, admissionFailure.message);
    if (!addRun) return deny('LINE_ADD_FRIEND_UNAVAILABLE', '目前無法加好友。');
    const run = await addRun;
    if ('error' in run) {
      options.audit?.failure({ ...diagnosticFailure('addFriendByMid', 'execute', run.error), ipcAction: request.type },
        { accountId: request.accountId, requestId: request.requestId }, 'FRIEND_ADD_FAILED', 'friend_add_attempt');
      return failure(request.requestId, 'LINE_ADD_FRIEND_FAILED', '無法送出加好友請求。', true);
    }
    auditAttempt(run.value.status, run.value.error, 'response');
    // After an added result the relation is read again (APK `contact/c.java:1764`, `:1796`, `ni3/j0.java:91`) and stored.
    // A failure of this read never changes the added result.
    let relation: ContactRelation | undefined;
    if (run.value.status === 'added' && addBinding && options.workers.readContactRelation) {
      try {
        const read = await options.workers.readContactRelation({ type: 'readContactRelation', ...pickWorkerBinding(addBinding),
          requestId: randomUUID(), targetMid: request.targetMid });
        if (read.ok) {
          relation = read.relation;
          await storeContactRelation(request.accountId, request.targetMid, read.relation, request.type, request.requestId);
        }
      } catch { /* The read never changes the added result. */ }
    }
    return { type: 'addFriendFromChat', requestId: request.requestId, ok: true, status: run.value.status, error: run.value.error,
      ...(relation ? { relation } : {}) };
  }
  if (request.type === 'readChatMemberCard') {
    // The member card of a group or room chat. The local contact row is used when it gives a relation. The server is read only when
    // there is no local row or its native_status is NULL (APK `contact/c.java:3110-3139`). The checks are those of addFriendFromChat.
    if (!await settings.getLineAddFriendBasis().catch(() => false)) return failure(request.requestId, 'ADD_FRIEND_DISABLED', '尚未開啟「由聊天室加好友」。');
    type RelationRun = { value: Extract<LineWorkerEvent, { type: 'contactRelationResult' }> } | { error: unknown };
    let localRelation: ContactRelation | null = null;
    let readRun: Promise<RelationRun> | undefined;
    const admissionFailure = await supervisor.runLifecycle(async () => {
      const account = await accounts.getAccount(request.accountId);
      // Only the Agent account has the entry. The Primary Admin is refused.
      if (account?.productRole !== 'AGENT') return { code: 'SIDE_EFFECT_DENIED', message: '只有 Agent 帳號可以加好友。' };
      if (!account.ownMid || account.mode !== 'ACTIVE_CONTROL') return { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE 帳號尚未啟用。' };
      if (!await canWriteLine(request.accountId)) return { code: 'EXTERNAL_MONITOR_READ_ONLY', message: 'External monitoring is read-only.' };
      const binding = await options.workers.binding(request.accountId);
      if (!binding || binding.mode !== 'ACTIVE_CONTROL' || !options.workers.isCurrentManualSendBinding(binding)) {
        return { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE worker 尚未就緒。' };
      }
      if (!lineService().isAuthenticatedReady(binding)) return { code: 'ACCOUNT_NOT_READY', message: 'LINE 帳號尚未完成登入與連線。' };
      if (request.chatType !== 'group' && request.chatType !== 'room') return { code: 'SIDE_EFFECT_DENIED', message: '這個聊天室沒有成員名片。' };
      localRelation = await messages.getContactRelation(request.accountId, request.targetMid);
      if (localRelation) return null;
      if (!options.workers.readContactRelation) return { code: 'LINE_ADD_FRIEND_UNAVAILABLE', message: '目前無法讀取好友關係。' };
      readRun = options.workers.readContactRelation({ type: 'readContactRelation', ...pickWorkerBinding(binding), requestId: randomUUID(),
        targetMid: request.targetMid }).then((value): RelationRun => ({ value }), (error: unknown): RelationRun => ({ error }));
      return null;
    });
    if (admissionFailure) return failure(request.requestId, admissionFailure.code, admissionFailure.message);
    let relation: ContactRelation | null = localRelation;
    if (!relation) {
      const run = await readRun;
      if (!run) return failure(request.requestId, 'LINE_ADD_FRIEND_UNAVAILABLE', '目前無法讀取好友關係。');
      if ('error' in run) {
        options.audit?.failure({ ...diagnosticFailure('checkFriendRelation', 'execute', run.error), ipcAction: request.type },
          { accountId: request.accountId, requestId: request.requestId }, 'FRIEND_RELATION_CHECK_FAILED');
        return failure(request.requestId, 'LINE_CONTACT_RELATION_READ_FAILED', '無法讀取好友關係。', true);
      }
      if (!run.value.ok) {
        const code = run.value.error;
        options.audit?.failure({ ...diagnosticFailure('checkFriendRelation', 'response'), ipcAction: request.type,
          ...(/^[A-Za-z0-9_.:-]{1,160}$/.test(code) ? { detail: `code:${code}` } : {}) },
        { accountId: request.accountId, requestId: request.requestId }, 'FRIEND_RELATION_CHECK_FAILED');
        return failure(request.requestId, 'LINE_CONTACT_RELATION_READ_FAILED', lineResultErrorMessage(code, '無法讀取好友關係。'), true,
          isLineServerErrorCode(code) ? code : undefined);
      }
      relation = run.value.relation;
      await storeContactRelation(request.accountId, request.targetMid, relation, request.type, request.requestId);
    }
    // A room has no group flag. A group row without the flag has none either. The APK treats both as true.
    const canAddMemberAsFriend = request.chatType === 'group'
      ? await messages.getChatCanAddMemberAsFriend(request.accountId, request.chatType, request.chatId).catch(() => null) : null;
    return { type: 'readChatMemberCard', requestId: request.requestId, ok: true, relation, addable: memberCardAddable(relation, canAddMemberAsFriend) };
  }
  if (request.type === 'sendManualMedia') {
    type ManualMediaAdmissionResult = { failure: { code: string; message: string } }
      | { binding: Bound; chatType: 'direct' | 'group' | 'community' };
    const admission: ManualMediaAdmissionResult = await supervisor.runLifecycle(async (): Promise<ManualMediaAdmissionResult> => {
      if (!await canWriteLine(request.accountId)) return { failure: { code: 'EXTERNAL_MONITOR_READ_ONLY', message: 'External monitoring is read-only.' } };
      if (isLocalAgentRoom(request) || (request.chatType !== 'direct' && request.chatType !== 'group' && request.chatType !== 'community')) {
        return { failure: { code: 'LINE_MEDIA_UNSUPPORTED_CHAT', message: 'Attachments can only be sent to direct, group and community chats.' } };
      }
      const account = await accounts.getAccount(request.accountId);
      if (!account?.ownMid || (account.productRole !== 'AGENT' && account.productRole !== 'PRIMARY_ADMIN') || account.mode === 'PAUSED') {
        return { failure: { code: 'ACCOUNT_NOT_READY', message: 'LINE account is not ready for manual sending.' } };
      }
      const current = await options.workers.binding(request.accountId);
      if (!current || current.mode === 'PAUSED' || !options.workers.isCurrentManualSendBinding(current)) {
        return { failure: { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE worker is not ready for manual sending.' } };
      }
      if (!lineService().isAuthenticatedReady(current)) return { failure: { code: 'ACCOUNT_NOT_READY', message: 'LINE account has not completed native login and connection readiness.' } };
      const refusal = await manualTargetRefusal(messages, request);
      if (refusal) return { failure: refusal };
      if (request.files.length > 0 && !options.workers.sendMedia) return { failure: { code: 'LINE_MEDIA_UNAVAILABLE', message: 'LINE media sending is unavailable.' } };
      return { binding: current, chatType: request.chatType };
    });
    if ('failure' in admission) return failure(request.requestId, admission.failure.code, admission.failure.message);
    if (signal?.aborted) return failure(request.requestId, 'LINE_SEND_NOT_STARTED', 'LINE attachment send was cancelled before staging.');
    let staged: Awaited<ReturnType<typeof stageManualMedia>> | undefined;
    try {
      staged = await stageManualMedia(request.files, undefined, signal);
      if (signal?.aborted) return failure(request.requestId, 'LINE_SEND_NOT_STARTED', 'LINE attachment send was cancelled before worker admission.');
      // linejs sends an image to a community and has no community file send: refuse the whole request before the first item goes out.
      if (admission.chatType === 'community' && staged.items.some((item) => item.kind !== 'image')) {
        return failure(request.requestId, 'COMMUNITY_SEND_UNSUPPORTED', 'A community chat can receive images only.');
      }
      for (const [itemIndex, item] of staged.items.entries()) {
        const result = await options.workers.sendMedia!({ accountId: request.accountId, workerInstanceId: admission.binding.workerInstanceId,
          controlEpoch: admission.binding.controlEpoch, chatType: admission.chatType, chatId: request.chatId, requestId: randomUUID(),
          kind: item.kind, filePath: item.filePath, fileName: item.fileName, sizeBytes: item.sizeBytes, sha256: item.sha256,
          manualSend: true }, signal);
        if (result.status !== 'sent' && !isLineServerErrorCode(result.error)) recordSendFault(options.audit, { accountId: request.accountId,
          requestId: result.requestId, operation: 'sendMedia' }, workerFault(result, result.status === 'failed' ? 'failed' : 'unknown'));
        if (result.status !== 'sent') return result.status === 'failed'
          ? failure(request.requestId, 'LINE_SEND_NOT_STARTED', lineResultErrorMessage(result.error, 'LINE attachment was not sent.', result.detail), false,
            isLineServerErrorCode(result.error) ? result.error : undefined)
          : failure(request.requestId, 'LINE_SEND_OUTCOME_UNKNOWN', 'LINE attachment outcome is unknown.');
        // The sent file is stored from the local bytes. The app does not download its own file again from LINE.
        const sentBytes = request.files[itemIndex]?.bytes;
        if (result.messageId && sentBytes) {
          void attachmentService().storeSentMedia({ accountId: request.accountId, chatType: admission.chatType, chatId: request.chatId,
            messageId: result.messageId, name: item.fileName, bytes: sentBytes }).catch(() => undefined);
        }
      }
      return accepted(request.requestId);
    } catch (error) {
      if (error instanceof ManualMediaError) return failure(request.requestId, 'LINE_SEND_NOT_STARTED', error.message);
      // The thrown gateway reason is kept in the audit row; the user text stays the same.
      recordSendFault(options.audit, { accountId: request.accountId, requestId: request.requestId, operation: 'sendMedia' },
        gatewayFault(error));
      if (error instanceof ManualSendNotStartedError) return failure(request.requestId, 'LINE_SEND_NOT_STARTED', error.message);
      return failure(request.requestId, 'LINE_SEND_OUTCOME_UNKNOWN', 'LINE send outcome is unknown.');
    } finally { await staged?.cleanup().catch(() => undefined); }
  }
  if (request.type === 'unsendMessage') {
    if (!['direct', 'group', 'room', 'community'].includes(request.chatType)) return failure(request.requestId, 'UNSEND_CHAT_UNSUPPORTED', 'This conversation does not support message unsend.');
    const chatType = request.chatType as 'direct' | 'group' | 'room' | 'community';
    if (!options.workers.unsend) return failure(request.requestId, 'LINE_UNSEND_NOT_STARTED', 'LINE worker does not support message unsend.');
    let resultPromise: Promise<Extract<LineWorkerEvent, { type: 'unsendResult' }>> | undefined;
    let ownMid: string | undefined;
    let ownSenderMid: string | undefined;
    const admissionFailure = await supervisor.runLifecycle(async () => {
      if (!await canWriteLine(request.accountId)) return { code: 'EXTERNAL_MONITOR_READ_ONLY', message: 'External monitoring is read-only.' };
      if (isLocalAgentRoom(request)) return { code: 'LOCAL_ROUTE_DENIED', message: 'This conversation is local only.' };
      const account = await accounts.getAccount(request.accountId);
      if (!account?.ownMid || (account.productRole !== 'AGENT' && account.productRole !== 'PRIMARY_ADMIN') || account.mode === 'PAUSED') {
        return { code: 'ACCOUNT_NOT_READY', message: 'LINE account is not ready to unsend messages.' };
      }
      // In a community the sender of an own message is the own Square member MID, not the Talk MID.
      const senderMid = chatType === 'community' ? await deps.communityOwnMember?.(request.accountId, request.chatId) ?? null : account.ownMid;
      if (!senderMid) return { code: 'MESSAGE_NOT_ELIGIBLE', message: 'Only your own unrecalled messages can be unsent.' };
      const storedMessage = await messages.getMessage(request, request.messageId);
      if (!storedMessage || storedMessage.senderId !== senderMid || storedMessage.content?.type === 'unsent' || storedMessage.sourceDeleted) {
        return { code: 'MESSAGE_NOT_ELIGIBLE', message: 'Only your own unrecalled messages can be unsent.' };
      }
      const binding = await options.workers.binding(request.accountId);
      if (!binding || binding.mode === 'PAUSED' || !options.workers.isCurrentManualSendBinding(binding)) {
        return { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE worker is not ready to unsend messages.' };
      }
      if (!lineService().isAuthenticatedReady(binding)) return { code: 'ACCOUNT_NOT_READY', message: 'LINE account is not connected.' };
      // The account authority check uses the Talk own MID. The message owner check uses the sender MID (the Square member MID in a community).
      ownMid = account.ownMid;
      ownSenderMid = senderMid;
      // The worker command needs the sender MID for a community and refuses it in another chat (worker-v2 schema).
      resultPromise = options.workers.unsend!({ type: 'unsendMessage', ...binding, accountId: request.accountId,
        chatType, chatId: request.chatId, requestId: request.requestId, messageId: request.messageId,
        ...(chatType === 'community' ? { senderMid } : {}) });
      return null;
    });
    if (admissionFailure) return failure(request.requestId, admissionFailure.code, admissionFailure.message);
    if (!resultPromise || !ownMid || !ownSenderMid) return failure(request.requestId, 'LINE_UNSEND_NOT_STARTED', 'LINE account is not ready to unsend messages.');
    const result = await resultPromise;
    if (result.status !== 'unsent' && !isLineServerErrorCode(result.error)) recordSendFault(options.audit, { accountId: request.accountId,
      requestId: request.requestId, operation: 'unsendMessage' }, workerFault({ error: result.error, detail: result.detail }, result.status === 'failed' ? 'failed' : 'unknown'));
    if (result.status === 'failed') return failure(request.requestId, 'LINE_UNSEND_NOT_STARTED',
      lineResultErrorMessage(result.error, 'LINE message was not unsent.', result.detail), false,
      isLineServerErrorCode(result.error) ? result.error : undefined);
    if (result.status === 'unknown') return failure(request.requestId, 'LINE_UNSEND_OUTCOME_UNKNOWN', 'LINE unsend outcome is unknown.');
    try {
      await messages.recordManualUnsend(request, request.messageId, ownMid, ownSenderMid);
      return accepted(request.requestId);
    } catch (error) {
      options.audit?.failure(diagnosticFailure('unsendMessage', 'persist', error), { requestId });
      return failure(request.requestId, 'LINE_UNSEND_RECONCILIATION_FAILED', 'LINE unsend succeeded but local reconciliation failed.');
    }
  }
  // The guard makes this line unreachable.
  throw new Error('Unreachable: unknown messaging request type');
}
