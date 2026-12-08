import type { LineTransportKind, LineWorkerEvent, WorkerBinding } from '@line-agent/contracts';
import { isLineServerErrorCode, relationAddServerError, talkServerError } from '@line-agent/contracts';
import { AUDIT_ERROR_CODES, type AuditErrorCode, type OperationalAudit } from '../../services/operational-audit.js';
import type { SecretStore } from '../../services/secret-store.js';

/** The part of the facade options that the diagnostic records read. */
type AuditOptions = { audit?: OperationalAudit };

function workerOperationErrorCode(code: string): AuditErrorCode {
  if (AUDIT_ERROR_CODES.includes(code as AuditErrorCode) && code !== 'UNKNOWN') return code as AuditErrorCode;
  return 'WORKER_OPERATION_FAILED';
}

export function recordWorkerDiagnostic(options: AuditOptions, event: Extract<LineWorkerEvent,
  { type: 'error' | 'catalogRefreshStatus' }>): void {
  if (!options.audit) return;
  try {
    if (event.type === 'catalogRefreshStatus') {
      const upstreamCode = event.state === 'degraded' && event.serverError
        ? talkServerError(event.serverError.slice('LINE_TALK_'.length))?.upstreamCode : undefined;
      options.audit.observed('line_catalog_refresh', { initiator: 'worker', accountId: event.accountId,
        workerInstanceId: event.workerInstanceId,
        ...(upstreamCode === undefined ? {} : { diagnostic: { operation: 'catalog_refresh', stage: 'read',
          category: 'denied', recovery: 'none', upstreamCode } as const }),
        ...(event.state === 'degraded'
          ? { errorCode: workerOperationErrorCode(event.serverError ?? event.code) } : { resultCode: 'catalog_refresh_recovered' }) });
      return;
    }
    const errorCode = workerOperationErrorCode(event.code);
    if (!AUDIT_ERROR_CODES.includes(errorCode)) return;
    if (event.diagnostic) {
      options.audit.failure(event.diagnostic, { initiator: 'worker', accountId: event.accountId,
        workerInstanceId: event.workerInstanceId, ...(event.requestId ? { requestId: event.requestId } : {}),
        background: !event.requestId && (event.diagnostic.operation === 'poll' || event.diagnostic.category === 'event_publish_failed' || event.diagnostic.category === 'queue_full') }, errorCode, 'worker_operation_error');
      return;
    }
    options.audit.observed('worker_operation_error', { initiator: 'worker', accountId: event.accountId,
      workerInstanceId: event.workerInstanceId, errorCode,
      ...(event.diagnostic ? { diagnostic: event.diagnostic } : {}),
      ...(event.requestId ? { requestId: event.requestId } : {}) });
  } catch { /* Diagnostics cannot affect command results or worker readiness. */ }
}

export function recordKnownServerResult(options: AuditOptions, event: Extract<LineWorkerEvent,
  { type: 'ownProfileResult' | 'sendResult' | 'unsendResult' | 'addFriendResult' }>): void {
  if (!options.audit || typeof event.error !== 'string' || !isLineServerErrorCode(event.error)) return;
  const relation = event.type === 'addFriendResult';
  // A LINE server code of either family is a real code. An add-friend call can return a Talk code or a Relation code.
  const projection = event.error.startsWith('LINE_RELATION_ADD_') ? relationAddServerError(event.error.slice('LINE_RELATION_ADD_'.length))
    : event.error.startsWith('LINE_TALK_') ? talkServerError(event.error.slice('LINE_TALK_'.length)) : null;
  if (!projection) return;
  const operation = event.type === 'ownProfileResult' ? 'refreshOwnProfile' : event.type === 'sendResult' ? 'sendText'
    : event.type === 'unsendResult' ? 'unsendMessage' : 'addFriendByMid';
  try {
    options.audit.failure({ operation, stage: 'response', category: 'denied', recovery: 'none',
      upstreamCode: projection.upstreamCode }, { initiator: 'worker', accountId: event.accountId,
      workerInstanceId: event.workerInstanceId, requestId: event.requestId }, projection.code,
    relation ? 'friend_add_attempt' : 'worker_operation_error');
  } catch { /* Diagnostics cannot affect command results. */ }
}

export function recordAttachmentServerResult(options: AuditOptions,
  event: Extract<LineWorkerEvent, { type: 'attachmentResult'; status: 'failed' | 'expired' }>): void {
  if (!options.audit || !event.serverErrorCode?.startsWith('LINE_TALK_')) return;
  const projection = talkServerError(event.serverErrorCode.slice('LINE_TALK_'.length));
  if (!projection || event.upstreamCode !== projection.upstreamCode) return;
  try {
    options.audit.failure({ operation: 'downloadAttachment', stage: 'response', category: 'denied',
      recovery: 'none', upstreamCode: projection.upstreamCode },
    { initiator: 'worker', accountId: event.accountId, workerInstanceId: event.workerInstanceId,
      requestId: event.attachmentId }, projection.code, 'worker_operation_error');
  } catch { /* Diagnostics cannot affect downloads. */ }
}

export const auditWorkerStop = async (options: AuditOptions, binding: WorkerBinding, stop: () => Promise<void>, initiator: 'user' | 'system' = 'system'): Promise<void> => {
  const correlationId = options.audit?.request('worker_stop', { initiator, accountId: binding.accountId,
    workerInstanceId: binding.workerInstanceId, reasonCode: 'operator_action' });
  try {
    await stop();
    if (correlationId) options.audit?.complete(correlationId, 'succeeded', { resultCode: 'worker_stopped' });
  } catch (error) {
    if (correlationId) options.audit?.complete(correlationId, 'failed', { errorCode: 'WORKER_STOP_FAILED' });
    throw error;
  }
};
export const auditSecretClear = async (options: AuditOptions & { secretStore?: Pick<SecretStore, 'clear'> }, accountId: string, initiator: 'user' | 'system', correlation?: { requestId?: string; loginAttemptId?: string },
  lineTransport?: LineTransportKind): Promise<void> => {
  if (!options.secretStore) return;
  const correlationId = options.audit?.request('secret_clear', { initiator, accountId,
    ...(correlation?.requestId ? { requestId: correlation.requestId } : {}),
    ...(correlation?.loginAttemptId ? { loginAttemptId: correlation.loginAttemptId } : {}),
    reasonCode: initiator === 'user' ? 'operator_action' : 'auth_invalidated' });
  try {
    await options.secretStore.clear(accountId, lineTransport);
    if (correlationId) options.audit?.complete(correlationId, 'succeeded', { resultCode: 'secret_removed' });
  } catch (error) {
    if (correlationId) options.audit?.complete(correlationId, 'failed', { errorCode: 'SECRET_CLEAR_FAILED' });
    throw error;
  }
};
