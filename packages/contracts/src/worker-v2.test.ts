import { describe, expect, it } from 'vitest';
import { resolveLineTransport } from './account.js';
import { ArchiveInboundEnvelopeSchema, InboundEnvelopeSchema, TalkInboundEnvelopeSchema } from './line.js';
import { LineWorkerCommandSchema, LineWorkerEventSchema, SQUARE_BATCH_MAX_ENVELOPES } from './worker-v2.js';

const binding = { accountId: 'account-A', workerInstanceId: 'worker-1', controlEpoch: 7 };
const cursor = { version: 1, revision: '1', globalRev: '2', individualRev: '3' };

it('binds logout commands and results to the complete worker identity and request id', () => {
  const command = { type: 'logout', ...binding, requestId: 'logout-1' };
  expect(LineWorkerCommandSchema.safeParse(command).success).toBe(true);
  expect(LineWorkerCommandSchema.safeParse({ ...command, path: '/RS4' }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ type: 'logoutResult', ...binding, requestId: 'logout-1', ok: true, error: null }).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ type: 'logoutResult', ...binding, requestId: 'logout-1', ok: false,
    error: 'LINE_AUTH_INVALIDATED' }).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ type: 'logoutResult', ...binding, requestId: 'logout-1', ok: true,
    error: 'LINE_AUTH_INVALIDATED' }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ type: 'logoutResult', ...binding, requestId: 'logout-1', ok: false,
    error: 'private server message' }).success).toBe(false);
});

it('accepts a syncConfirmed event only with the worker binding and no extra field', () => {
  const event = { type: 'syncConfirmed', ...binding };
  expect(LineWorkerEventSchema.safeParse(event).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ type: 'syncConfirmed', accountId: 'account-A' }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...event, extra: true }).success).toBe(false);
});

it('accepts only restricted Talk codes on failed attachment IPC events', () => {
  const event = { type: 'attachmentResult', ...binding, chatType: 'group', chatId: 'c-group',
    attachmentId: '11111111-1111-4111-8111-111111111111',
    attemptToken: '22222222-2222-4222-8222-222222222222', status: 'failed',
    error: 'LINE_OBS_TOKEN_RPC_FAILED', serverErrorCode: 'LINE_TALK_E2EE_UPDATE_RECEIVER_KEY', upstreamCode: 84 };
  expect(LineWorkerEventSchema.safeParse(event).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ ...event, serverErrorCode: 'LINE_TALK_PRIVATE_SERVER_MESSAGE' }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...event, serverErrorCode: 'token=private' }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...event, upstreamCode: 'token=private' }).success).toBe(false);
});

it('bounds chat resource reads and image result payloads', () => {
  const command = { type: 'chatResourceRead', ...binding, chatType: 'group', chatId: `c${'a'.repeat(32)}`,
    requestId: 'resource-1', action: 'downloadAlbumPhoto', albumId: 'album-1', photoId: 'photo-1', oid: 'oid-1',
    prefix: 'album/a', maxBytes: 1024, timeoutMs: 10_000 };
  expect(LineWorkerCommandSchema.safeParse(command).success).toBe(true);
  expect(LineWorkerCommandSchema.safeParse({ ...command, maxBytes: 20 * 1024 * 1024 + 1 }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ ...command, albumId: undefined }).success).toBe(false);
  const event = { type: 'chatResourceResult', ...binding, chatType: 'group', chatId: command.chatId,
    requestId: command.requestId, action: command.action, ok: true, error: null, bytes: new Uint8Array([1, 2]) };
  expect(LineWorkerEventSchema.safeParse(event).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ ...event, bytes: new Uint8Array(20 * 1024 * 1024 + 1) }).success).toBe(false);
  const { bytes: _bytes, ...eventBase } = event;
  const failed = { ...eventBase, action: 'listNotes', ok: false, error: 'response_code_invalid' };
  for (const responseCode of [-1_000_000_000, 1_000_000_000, 'missing', 'non_numeric']) {
    expect(LineWorkerEventSchema.safeParse({ ...failed, responseCode }).success).toBe(true);
  }
  expect(LineWorkerEventSchema.safeParse({ ...event, responseCode: 403 }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...failed, action: 'listAlbums', responseCode: 403 }).success).toBe(false);
  for (const responseCode of [-1_000_000_001, 1_000_000_001, 'private response']) {
    expect(LineWorkerEventSchema.safeParse({ ...failed, responseCode }).success).toBe(false);
  }
  const albumFailure = { ...eventBase, action: 'listAlbums', ok: false, error: 'response_code_invalid',
    failureKind: 'linejs_internal', upstreamCode: 102001 };
  expect(LineWorkerEventSchema.safeParse(albumFailure).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ ...albumFailure, upstreamCode: 'private response' }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...albumFailure, upstreamStatus: 503 }).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ ...event, failureKind: 'other' }).success).toBe(false);
});

it('carries optional nullable picture paths through login identity and scoped catalog entries', () => {
  const login = LineWorkerEventSchema.parse({ type: 'login', ...binding, loginAttemptId: 'attempt-1',
    ownMid: 'u-self', displayName: 'Agent', picturePath: 'https://profile.line-scdn.net/avatar.png' });
  const cleared = LineWorkerEventSchema.parse({ type: 'login', ...binding, loginAttemptId: 'attempt-1',
    ownMid: 'u-self', displayName: 'Agent', picturePath: null });
  const catalog = LineWorkerEventSchema.parse({ type: 'conversationCatalog', ...binding, conversations: [{
    chatType: 'group', chatId: 'c-room', title: 'Room', picturePath: null,
    members: [{ memberId: 'u-peer', displayName: 'Peer', picturePath: 'https://obs.line-apps.com/p.png' }],
  }] });

  expect(login).toMatchObject({ picturePath: 'https://profile.line-scdn.net/avatar.png' });
  expect(cleared).toMatchObject({ picturePath: null });
  expect(catalog).toMatchObject({ conversations: [{ picturePath: null,
    members: [{ picturePath: 'https://obs.line-apps.com/p.png' }] }] });
  const unknown = LineWorkerEventSchema.parse({ type: 'login', ...binding, loginAttemptId: 'attempt-1',
    ownMid: 'u-self', displayName: 'Agent' });
  expect(unknown).not.toHaveProperty('picturePath');
});

it('requires identity and login-attempt correlation on QR bootstrap and private secret commands', () => {
  expect(LineWorkerCommandSchema.safeParse({ type: 'loginQr', ...binding, loginAttemptId: 'login-1' }).success).toBe(true);
  expect(LineWorkerCommandSchema.safeParse({ type: 'loginQr', ...binding }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ type: 'qr', ...binding, loginAttemptId: 'login-1', code: 'url' }).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ type: 'qr', code: 'url' }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ type: 'setSecretState', ...binding, loginAttemptId: 'login-1',
    secrets: { token: null, qrCert: null, e2eeStorage: {} } }).success).toBe(true);
});

it('accepts only fixed, attempt-correlated terminal login failure diagnostics', () => {
  const failure = { type: 'loginFailure', ...binding, loginAttemptId: 'attempt-1', code: 'LOGIN_TIMEOUT',
    message: 'LINE login timed out. Try again.' };
  expect(LineWorkerEventSchema.safeParse(failure).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ ...failure, loginAttemptId: undefined }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...failure, code: 'NOT_AUTHORIZED_DEVICE' }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...failure, message: 'token:secret' }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...failure, rawError: 'response body' }).success).toBe(false);
});

it('accepts only enumerated worker command failure codes', () => {
  const failure = { type: 'error', ...binding, code: 'HISTORY_READ_FAILED',
    message: 'LINE chat history could not be read.', retryable: false };
  expect(LineWorkerEventSchema.safeParse(failure).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ ...failure, code: 'private exception text' }).success).toBe(false);
});

it('requires the owner-bound worker protocol version on init and acknowledges only the same version', () => {
  expect(LineWorkerCommandSchema.safeParse({ type: 'init', ...binding, mode: 'MONITOR_ONLY', durableCursor: cursor }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ type: 'init', ...binding, transportOwnerId: 'owner-1', transportGeneration: 1,
    writeGrantVersion: 1, protocolVersion: 5, mode: 'MONITOR_ONLY', durableCursor: cursor }).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ type: 'workerProtocolAck', ...binding, transportOwnerId: 'owner-1',
    transportGeneration: 1, writeGrantVersion: 1, protocolVersion: 5, manualSend: true }).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ type: 'workerProtocolAck', ...binding, transportOwnerId: 'owner-1',
    transportGeneration: 1, writeGrantVersion: 1, protocolVersion: 5 }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ type: 'init', ...binding, protocolVersion: 2, mode: 'MONITOR_ONLY', durableCursor: cursor }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ type: 'workerProtocolAck', ...binding, protocolVersion: 2 }).success).toBe(false);
});

it('rejects forged RPC names and unknown fields from Main commands', () => {
  expect(LineWorkerCommandSchema.safeParse({ type: 'sendText', ...binding,
    chatType: 'group', chatId: 'c1', requestId: 'send-1', text: 'hello', methodName: 'sendMessage' }).success).toBe(false);
});

it('correlates a physical send with transport owner, grant, operation, attempt, and one-shot permit identities', () => {
  const command = { type: 'sendText', ...binding, transportOwnerId: 'owner-1', transportGeneration: 3,
    writeGrantVersion: 8, operationId: 'operation-1', attemptId: 'attempt-1', effectPermit: 'permit-1',
    chatType: 'group', chatId: 'c1', requestId: 'send-1', text: 'hello', replyToMessageId: null };
  expect(LineWorkerCommandSchema.safeParse(command).success).toBe(true);
  expect(LineWorkerCommandSchema.safeParse({ ...command, transportGeneration: -1 }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ ...command, effectPermit: '' }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ type: 'sendResult', accountId: binding.accountId,
    workerInstanceId: binding.workerInstanceId, controlEpoch: binding.controlEpoch, transportOwnerId: 'owner-1',
    transportGeneration: 3, writeGrantVersion: 8, operationId: 'operation-1', attemptId: 'attempt-1',
    requestId: 'send-1', status: 'unknown', messageId: null, error: 'TRANSPORT_OUTCOME_UNKNOWN' }).success).toBe(true);
});

it('accepts sendMedia only for direct, group and community chats with bounded size, name and hash', () => {
  const command = { type: 'sendMedia', ...binding, chatType: 'group', chatId: 'c1', requestId: 'media-1', kind: 'image',
    filePath: 'C:\\work\\a.png', fileName: 'a.png', sizeBytes: 10, sha256: 'a'.repeat(64), timeoutMs: 120_000,
    operationId: 'op-1', attemptId: 'attempt-1', effectPermit: 'permit-1' };
  expect(LineWorkerCommandSchema.safeParse(command).success).toBe(true);
  expect(LineWorkerCommandSchema.safeParse({ ...command, chatType: 'direct', kind: 'file', sizeBytes: 100 * 1024 * 1024 }).success).toBe(true);
  expect(LineWorkerCommandSchema.safeParse({ ...command, chatType: 'community', chatId: `m${'1'.repeat(32)}` }).success).toBe(true);
  expect(LineWorkerCommandSchema.safeParse({ ...command, chatType: 'room' }).success).toBe(false);
  // A thread passes the schema; the worker answers it with COMMUNITY_SEND_UNSUPPORTED before it reads the file.
  expect(LineWorkerCommandSchema.safeParse({ ...command, chatType: 'thread', chatId: 'thread-mid-1' }).success).toBe(true);
  expect(LineWorkerCommandSchema.safeParse({ ...command, sizeBytes: 20 * 1024 * 1024 + 1 }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ ...command, kind: 'file', sizeBytes: 100 * 1024 * 1024 + 1 }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ ...command, sizeBytes: 0 }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ ...command, fileName: 'x'.repeat(181) }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ ...command, fileName: '\u4e2d'.repeat(61) }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ ...command, fileName: '' }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ ...command, sha256: 'A'.repeat(64) }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ ...command, filePath: 'relative/a.png' }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ ...command, effectPermit: '' }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ ...command, kind: 'video' }).success).toBe(false);
});

it('accepts only owner-bound reaction commands for a decimal source message and supported reaction', () => {
  const command = { type: 'reactMessage', ...binding, transportOwnerId: 'owner-1', transportGeneration: 3,
    writeGrantVersion: 8, chatType: 'direct', chatId: 'u-peer', requestId: 'reaction-1',
    messageId: '987654321', reaction: 'AMAZING' };
  expect(LineWorkerCommandSchema.safeParse(command).success).toBe(true);
  expect(LineWorkerCommandSchema.safeParse({ ...command, messageId: 'not-decimal' }).success).toBe(false);
  for (const reaction of ['NICE', 'AMAZING', 'FUN', 'LOVE', 'SAD', 'OMG', 'UNDO']) {
    expect(LineWorkerCommandSchema.safeParse({ ...command, reaction }).success).toBe(true);
  }
  expect(LineWorkerCommandSchema.safeParse({ ...command, reaction: 'HEART' }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ ...command, transportGeneration: -1 }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ ...command, rpcName: 'react' }).success).toBe(false);
});

it('binds relation commands and results to the exact LINE user MID and current worker identity', () => {
  const owner = { ...binding, transportOwnerId: 'owner-1', transportGeneration: 4, writeGrantVersion: 9 };
  const check = { type: 'checkFriendRelation', ...owner, requestId: 'check-1', targetMid: `u${'a'.repeat(32)}` };
  const add = { type: 'addFriendByMid', ...owner, requestId: 'add-1', targetMid: `u${'b'.repeat(32)}` };
  expect(LineWorkerCommandSchema.safeParse(check).success).toBe(true);
  expect(LineWorkerCommandSchema.safeParse(add).success).toBe(true);
  expect(LineWorkerCommandSchema.safeParse({ ...add, sourceChatMid: `c${'d'.repeat(32)}` }).success).toBe(true);
  expect(LineWorkerCommandSchema.safeParse({ ...add, sourceChatMid: 'invalid-chat' }).success).toBe(false);
  const basisAdd = { type: 'addFriendByBasis', ...owner, requestId: 'basis-1', targetMid: `u${'b'.repeat(32)}`, enabled: true,
    basis: { kind: 'qrTicket', ticket: 'tk-1_A' } };
  expect(LineWorkerCommandSchema.safeParse(basisAdd).success).toBe(true);
  expect(LineWorkerCommandSchema.safeParse({ ...basisAdd, basis: { kind: 'qrTicket', ticket: 'a b' } }).success).toBe(false);
  for (const targetMid of ['u-peer', `c${'a'.repeat(32)}`, `u${'g'.repeat(32)}`, `u${'a'.repeat(31)}`]) {
    expect(LineWorkerCommandSchema.safeParse({ ...check, targetMid }).success).toBe(false);
  }
  expect(LineWorkerEventSchema.safeParse({ type: 'friendRelationResult', ...owner, requestId: 'check-1',
    targetMid: check.targetMid, status: 'friend', error: null }).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ type: 'addFriendResult', ...owner, requestId: 'add-1',
    targetMid: add.targetMid, status: 'unknown', error: 'TRANSPORT_OUTCOME_UNKNOWN' }).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ type: 'addFriendResult', ...binding, requestId: 'add-1',
    targetMid: add.targetMid, status: 'added', error: null }).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ type: 'friendRelationResult', ...binding, requestId: 'check-1',
    targetMid: 'u-peer', status: 'friend', error: null }).success).toBe(false);
});

it('parses readContactRelation and contactRelationResult as strict objects', () => {
  const targetMid = `u${'a'.repeat(32)}`;
  const command = { type: 'readContactRelation', ...binding, requestId: 'rel-1', targetMid };
  expect(LineWorkerCommandSchema.safeParse(command).success).toBe(true);
  expect(LineWorkerCommandSchema.safeParse({ ...command, extra: 1 }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ ...command, targetMid: 'u-peer' }).success).toBe(false);
  const ok = { type: 'contactRelationResult', ...binding, requestId: 'rel-1', targetMid, ok: true, relation: 'FRIEND' };
  expect(LineWorkerEventSchema.safeParse(ok).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...ok, relation: 'UNREGISTERED' }).success).toBe(false);
  const failed = { type: 'contactRelationResult', ...binding, requestId: 'rel-1', targetMid, ok: false, error: 'LINE_TALK_NOT_FOUND' };
  expect(LineWorkerEventSchema.safeParse(failed).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ ...failed, extra: 1 }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...failed, relation: 'FRIEND' }).success).toBe(false);
});

it('parses generateOwnTicket and allows a ticket id only on an ok ownTicketResult', () => {
  const command = { type: 'generateOwnTicket', ...binding, requestId: 'ticket-1' };
  expect(LineWorkerCommandSchema.safeParse(command).success).toBe(true);
  expect(LineWorkerCommandSchema.safeParse({ ...command, requestId: undefined }).success).toBe(false);
  const ok = { type: 'ownTicketResult', ...binding, requestId: 'ticket-1', status: 'ok', ticketId: 'tk-1_A', error: null };
  expect(LineWorkerEventSchema.safeParse(ok).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ ...ok, ticketId: 'a b/é' }).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ ...ok, ticketId: '' }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...ok, ticketId: undefined }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...ok, status: 'failed', error: 'TICKET_INVALID' }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ type: 'ownTicketResult', ...binding, requestId: 'ticket-1', status: 'failed', error: 'TICKET_INVALID' }).success).toBe(true);
});

it('requires batch and cursor-after identities on durable acknowledgement', () => {
  expect(LineWorkerCommandSchema.safeParse({ type: 'ackBatch', ...binding, batchId: 'batch-1', cursorAfter: cursor }).success).toBe(true);
  expect(LineWorkerCommandSchema.safeParse({ type: 'ackBatch', ...binding, cursorAfter: cursor }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ type: 'ackBatch', ...binding, batchId: 'batch-1',
    cursorAfter: { ...cursor, revision: 1 } }).success).toBe(false);
});

it('requires a correlated mode acknowledgement for grants and drained revoke', () => {
  expect(LineWorkerEventSchema.safeParse({ type: 'modeAck', ...binding, mode: 'ACTIVE_CONTROL', drained: true }).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ type: 'modeAck', ...binding, mode: 'MONITOR_ONLY' }).success).toBe(false);
});

it('requires scoped internal and external attachment identities plus a supported kind', () => {
  const base = { type: 'downloadAttachment', ...binding, chatType: 'group', chatId: 'c-group',
    requestId: 'download-1', attemptToken: 'b7c252f7-8b1e-4fac-a9cc-69bc206c09a1', messageId: '9', attachmentId: '11111111-1111-4111-8111-111111111111',
    externalAttachmentId: 'OID_123', occurredAt: '2026-10-15T10:00:00.000Z', originalFileName: 'photo.png',
    lineMessage: { id: '9', chunks: [{ encoding: 'base64', data: 'AQID' }] },
    maxBytes: 1024, timeoutMs: 1000 };
  expect(LineWorkerCommandSchema.safeParse({ ...base, kind: 'image' }).success).toBe(true);
  expect(LineWorkerCommandSchema.safeParse({ ...base, kind: 'sticker' }).success).toBe(false);
  expect(LineWorkerCommandSchema.safeParse({ ...base, kind: 'image', accountId: '' }).success).toBe(false);
});

it('correlates attachment cancellation acknowledgement and result to one attempt token', () => {
  const attemptToken = 'b7c252f7-8b1e-4fac-a9cc-69bc206c09a1';
  expect(LineWorkerCommandSchema.safeParse({ type: 'cancelAttachmentDownload', ...binding,
    attachmentId: '11111111-1111-4111-8111-111111111111', attemptToken }).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ type: 'attachmentCancelAck', ...binding,
    attachmentId: '11111111-1111-4111-8111-111111111111', attemptToken, cancelled: true }).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ type: 'attachmentResult', accountId: binding.accountId,
    workerInstanceId: binding.workerInstanceId, chatType: 'group', chatId: 'c-group',
    attachmentId: '11111111-1111-4111-8111-111111111111', attemptToken, status: 'failed', error: 'CANCELLED' }).success).toBe(true);
});

it('validates a strict conversation catalog without coercing identifiers or exposing secret fields', () => {
  const event = {
    type: 'conversationCatalog', ...binding,
    conversations: [{
      chatType: 'group', chatId: 'c-group', title: 'Project',
      members: [{ memberId: 'u-alice', displayName: 'Alice' }],
    }],
  };
  expect(LineWorkerEventSchema.safeParse(event).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ ...event,
    conversations: [{ ...event.conversations[0], chatId: 123 }],
  }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...event,
    conversations: [{ ...event.conversations[0], canAddMemberAsFriend: false }],
  }).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ ...event,
    conversations: [{ ...event.conversations[0], canAddMemberAsFriend: 'no' }],
  }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...event, token: 'must-not-cross-worker-boundary' }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...event,
    conversations: [{ ...event.conversations[0], members: [{ memberId: 'u-alice', displayName: 'Alice', authToken: 'secret' }] }],
  }).success).toBe(false);
});

it('accepts only classified catalog refresh health events without raw diagnostic fields', () => {
  expect(LineWorkerEventSchema.safeParse({ type: 'catalogRefreshStatus', ...binding,
    state: 'degraded', code: 'CATALOG_REFRESH_FAILED' }).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ type: 'catalogRefreshStatus', ...binding,
    state: 'ready', code: 'CATALOG_REFRESH_RECOVERED' }).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ type: 'catalogRefreshStatus', ...binding,
    state: 'degraded', code: 'https://profile.line-scdn.net/path?token=secret' }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ type: 'catalogRefreshStatus', ...binding,
    state: 'degraded', code: 'CATALOG_REFRESH_FAILED', message: 'raw error' }).success).toBe(false);
});

const receiptBatch = { type: 'batch', ...binding, batchId: 'batch-1', cursorBefore: cursor, cursorAfter: cursor, envelopes: [] };
const validReceipt = { chatId: `c${'1'.repeat(32)}`, readerMid: `u${'a'.repeat(32)}`, messageId: '123', readAt: '2026-10-22T01:02:03.000Z' };

it('accepts batches with valid read receipts and batches from older workers without the field', () => {
  expect(LineWorkerEventSchema.parse({ ...receiptBatch, readReceipts: [validReceipt] })).toMatchObject({ readReceipts: [validReceipt] });
  expect(LineWorkerEventSchema.parse({ ...receiptBatch, readReceipts: [{ ...validReceipt, readAt: '2026-10-22T09:02:03+08:00' }] })).toBeTruthy();
  expect(LineWorkerEventSchema.parse(receiptBatch)).not.toHaveProperty('readReceipts');
});

const validUnsend = { chatId: `c${'1'.repeat(32)}`, messageId: '640083256712626194', kind: 'self', observedAt: '2026-11-11T01:02:03.000Z' };

it('accepts batches with valid unsends and batches without the field', () => {
  expect(LineWorkerEventSchema.parse({ ...receiptBatch, unsends: [validUnsend, { ...validUnsend, kind: 'notified' }] }))
    .toMatchObject({ unsends: [validUnsend, { kind: 'notified' }] });
  expect(LineWorkerEventSchema.parse(receiptBatch)).not.toHaveProperty('unsends');
});

it('rejects oversize or malformed unsends', () => {
  const many = Array.from({ length: 501 }, () => validUnsend);
  expect(LineWorkerEventSchema.safeParse({ ...receiptBatch, unsends: many }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...receiptBatch, unsends: many.slice(0, 500) }).success).toBe(true);
  for (const bad of [{ chatId: 'u-admin' }, { chatId: `m${'1'.repeat(32)}` }, { messageId: 'abc' }, { messageId: '' },
    { messageId: '9223372036854775808' }, { kind: 'other' }, { observedAt: 'yesterday' }, { extra: true }]) {
    expect(LineWorkerEventSchema.safeParse({ ...receiptBatch, unsends: [{ ...validUnsend, ...bad }] }).success).toBe(false);
  }
});

it('rejects oversize or malformed read receipts', () => {
  const many = Array.from({ length: 501 }, () => validReceipt);
  expect(LineWorkerEventSchema.safeParse({ ...receiptBatch, readReceipts: many }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...receiptBatch, readReceipts: many.slice(0, 500) }).success).toBe(true);
  for (const bad of [{ chatId: 'u-admin' }, { chatId: `m${'1'.repeat(32)}` }, { readerMid: `c${'a'.repeat(32)}` },
    { readerMid: 'u-short' }, { messageId: 'abc' }, { messageId: '' }, { messageId: '1'.repeat(21) }, { readAt: 'yesterday' },
    { extra: true }]) {
    expect(LineWorkerEventSchema.safeParse({ ...receiptBatch, readReceipts: [{ ...validReceipt, ...bad }] }).success).toBe(false);
  }
});

describe('sendText mentions', () => {
  const user = `u${'a'.repeat(32)}`;
  const other = `u${'b'.repeat(32)}`;
  const command = { type: 'sendText', ...binding, chatType: 'group', chatId: `c${'c'.repeat(32)}`, requestId: 'send-1',
    text: 'hi @Amy and @Bob', replyToMessageId: null };
  const parse = (mentions: unknown) => LineWorkerCommandSchema.safeParse({ ...command, mentions });
  it('accepts valid, ordered or unordered, non-overlapping ranges inside the text', () => {
    expect(LineWorkerCommandSchema.safeParse(command).success).toBe(true);
    expect(parse([{ start: 3, end: 7, userId: user }, { start: 12, end: 16, userId: other }]).success).toBe(true);
    expect(parse([{ start: 12, end: 16, userId: other }, { start: 3, end: 7, userId: user }]).success).toBe(true);
    expect(parse([]).success).toBe(true);
  });
  it('rejects ranges that are empty, outside the text, overlapping, not user MIDs, extra-keyed or too many', () => {
    expect(parse([{ start: 3, end: 3, userId: user }]).success).toBe(false);
    expect(parse([{ start: 3, end: 99, userId: user }]).success).toBe(false);
    expect(parse([{ start: 3, end: 8, userId: user }, { start: 7, end: 10, userId: other }]).success).toBe(false);
    expect(parse([{ start: 3, end: 7, userId: 'c-group' }]).success).toBe(false);
    expect(parse([{ start: 3, end: 7, userId: user, extra: 1 }]).success).toBe(false);
    expect(LineWorkerCommandSchema.safeParse({ ...command, text: 'x'.repeat(40),
      mentions: Array.from({ length: 21 }, (_, index) => ({ start: index, end: index + 1, userId: user })) }).success).toBe(false);
  });
  it('rejects a range that splits a surrogate pair', () => {
    expect(LineWorkerCommandSchema.safeParse({ ...command, text: '😀@Amy', mentions: [{ start: 1, end: 6, userId: user }] }).success).toBe(false);
    expect(LineWorkerCommandSchema.safeParse({ ...command, text: '😀@Amy', mentions: [{ start: 2, end: 6, userId: user }] }).success).toBe(true);
  });
  it('allows valid mentions on manualSendText and rejects an invalid range there', () => {
    expect(LineWorkerCommandSchema.safeParse({ ...command, type: 'manualSendText', mentions: [{ start: 3, end: 7, userId: user }] }).success).toBe(true);
    expect(LineWorkerCommandSchema.safeParse({ ...command, type: 'manualSendText', mentions: [{ start: 3, end: 99, userId: user }] }).success).toBe(false);
  });
});

describe('lineTransport on init', () => {
  const init = { type: 'init', ...binding, protocolVersion: 5, mode: 'MONITOR_ONLY', durableCursor: cursor };
  it('defaults to DESKTOPWIN and keeps every existing init valid', () => {
    const parsed = LineWorkerCommandSchema.parse(init);
    expect(parsed).not.toHaveProperty('lineTransport');
    expect(resolveLineTransport(parsed.type === 'init' ? parsed.lineTransport : undefined)).toBe('DESKTOPWIN');
    expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: 'DESKTOPWIN' }).success).toBe(true);
    // The download-only purpose is removed, so the strict init schema rejects it.
    expect(LineWorkerCommandSchema.safeParse({ ...init, purpose: 'DOWNLOAD_ONLY' }).success).toBe(false);
  });
  it('accepts CHROMEOS with an absolute ltsm directory', () => {
    expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: 'CHROMEOS' }).success).toBe(true);
    expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: 'CHROMEOS', chromeLtsmDir: 'C:/Users/u/AppData/Roaming/app/line-chrome/ltsm' }).success).toBe(true);
    expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: 'CHROMEOS', chromeLtsmDir: '/home/u/app/line-chrome/ltsm' }).success).toBe(true);
  });
  it('accepts an absolute trafficLogDir for both transports and rejects a relative one', () => {
    expect(LineWorkerCommandSchema.safeParse({ ...init, trafficLogDir: 'C:/u/logs/line-traffic' }).success).toBe(true);
    expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: 'CHROMEOS', trafficLogDir: '/u/logs/line-traffic' }).success).toBe(true);
    expect(LineWorkerCommandSchema.safeParse({ ...init, trafficLogDir: 'logs/line-traffic' }).success).toBe(false);
  });
  it('rejects bad combinations', () => {
    expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: 'CHROME' }).success).toBe(false);
    expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: 'CHROMEOS', application: 'DESKTOPWIN\t9.9.9\tWINDOWS\t10.0' }).success).toBe(false);
    expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: 'CHROMEOS', application: 'CHROMEOS\t3.7.1\tChrome_OS\t' }).success).toBe(false);
    expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: 'CHROMEOS', purpose: 'DOWNLOAD_ONLY' }).success).toBe(false);
    expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: 'CHROMEOS', chromeLtsmDir: 'relative/ltsm' }).success).toBe(false);
    expect(LineWorkerCommandSchema.safeParse({ ...init, chromeLtsmDir: '/abs/ltsm' }).success).toBe(false);
    expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: 'DESKTOPWIN', chromeLtsmDir: '/abs/ltsm' }).success).toBe(false);
    expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: 'CHROMEOS', unknownField: 1 }).success).toBe(false);
    expect(LineWorkerCommandSchema.safeParse({ ...init, legyEncrypted: true }).success).toBe(true);
    expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: 'DESKTOPWIN', legyEncrypted: false }).success).toBe(true);
    expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: 'CHROMEOS', legyEncrypted: true }).success).toBe(false);
    expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: 'IOSIPAD', legyEncrypted: true }).success).toBe(false);
    expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: 'IOSIPAD', squareReceive: true }).success).toBe(true);
    for (const device of ['DESKTOPMAC', 'ANDROIDSECONDARY']) {
      expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: device, legyEncrypted: true, squareReceive: true }).success).toBe(true);
      expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: device, chromeLtsmDir: '/abs/ltsm' }).success).toBe(false);
    }
  });
  it('carries the transport on the shared binding and types the unavailable-store error', () => {
    expect(LineWorkerCommandSchema.safeParse({ type: 'poll', ...binding, lineTransport: 'CHROMEOS' }).success).toBe(true);
    expect(LineWorkerEventSchema.safeParse({ type: 'error', ...binding, code: 'CHROME_LTSM_UNAVAILABLE', message: 'x', retryable: false,
      chromeLtsmStatus: 'wrong-version' }).success).toBe(true);
    expect(LineWorkerEventSchema.safeParse({ type: 'error', ...binding, code: 'CHROME_LTSM_UNAVAILABLE', message: 'x', retryable: false,
      chromeLtsmStatus: 'available' }).success).toBe(false);
  });
});

it('accepts an optional bounded detail on a LOGIN_FAILED failure only', () => {
  const failure = { type: 'loginFailure', ...binding, loginAttemptId: 'attempt-1', code: 'LOGIN_FAILED',
    message: 'LINE login failed. Try again.' };
  expect(LineWorkerEventSchema.safeParse(failure).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ ...failure, detail: 'qr_login_v2:ChromeApiError:qrCodeLoginV2:8' }).success).toBe(true);
  expect(LineWorkerEventSchema.safeParse({ ...failure, detail: 'has space' }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...failure, detail: 'a/b' }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...failure, detail: '' }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...failure, detail: 'a'.repeat(161) }).success).toBe(false);
  expect(LineWorkerEventSchema.safeParse({ ...failure, code: 'LOGIN_TIMEOUT', message: 'LINE login timed out. Try again.', detail: 'x' }).success).toBe(false);
});

describe('community (Square) receive protocol', () => {
  const chatId = `m${'1'.repeat(32)}`;
  const senderId = `p${'2'.repeat(32)}`;
  const envelope = { eventId: 'e-1', accountId: 'account-A', chatType: 'community', chatId, senderId, messageId: '9001',
    kind: 'text', text: 'hello', mentionIds: [], mentionRanges: [], replyToMessageId: null,
    ingestion: { source: 'live', cursor: null }, occurredAt: '2026-10-15T00:00:00.000Z', attachments: [],
    raw: { square: { eventType: 'RECEIVE_MESSAGE', own: false } } };
  const batch = { type: 'squareBatch', ...binding, batchId: 'sq-1', tokenBefore: null, tokenAfter: 'token-1', envelopes: [envelope],
    titles: [{ chatId, title: 'Synthetic Community' }] };

  it('keeps mention ranges and mention ids of one chat family, in both directions', () => {
    const p = `p${'3'.repeat(32)}`;
    const u = `u${'3'.repeat(32)}`;
    const range = (userId: string) => ({ text: '@A', mentionRanges: [{ start: 0, end: 2, userId }] });
    expect(InboundEnvelopeSchema.safeParse({ ...envelope, mentionIds: [p], ...range(p) }).success).toBe(true);
    expect(InboundEnvelopeSchema.safeParse({ ...envelope, mentionIds: [p, u], ...range(u) }).success).toBe(false);
    const talk = { ...envelope, chatType: 'group', chatId: `c${'1'.repeat(32)}`, senderId: `u${'2'.repeat(32)}` };
    expect(InboundEnvelopeSchema.safeParse({ ...talk, mentionIds: [u], ...range(u) }).success).toBe(true);
    expect(InboundEnvelopeSchema.safeParse({ ...talk, mentionIds: [p], ...range(p) }).success).toBe(false);
    expect(InboundEnvelopeSchema.safeParse({ ...talk, mentionIds: [u, p], ...range(u) }).success).toBe(false);
  });

  it('requires senderMid for a community unsend only, refuses a community chat resource read, and bounds the unsend detail', () => {
    const unsend = { type: 'unsendMessage', ...binding, chatType: 'community', chatId, requestId: 'u-1', messageId: '9', senderMid: senderId };
    expect(LineWorkerCommandSchema.safeParse(unsend).success).toBe(true);
    expect(LineWorkerCommandSchema.safeParse({ ...unsend, senderMid: undefined }).success).toBe(false);
    expect(LineWorkerCommandSchema.safeParse({ ...unsend, chatType: 'group', chatId: `c${'1'.repeat(32)}` }).success).toBe(false);
    expect(LineWorkerCommandSchema.safeParse({ ...unsend, chatType: 'group', chatId: `c${'1'.repeat(32)}`, senderMid: undefined }).success).toBe(true);
    expect(LineWorkerCommandSchema.safeParse({ type: 'chatResourceRead', ...binding, chatType: 'community', chatId, requestId: 'r-1',
      action: 'listAlbums', timeoutMs: 10_000 }).success).toBe(false);
    const result = { type: 'unsendResult', ...binding, chatType: 'community', chatId, requestId: 'u-1', messageId: '9', status: 'failed',
      error: 'LINE_SQUARE_REJECTED', detail: 'square:NOT_FOUND:3' };
    expect(LineWorkerEventSchema.safeParse(result).success).toBe(true);
    expect(LineWorkerEventSchema.safeParse({ ...result, detail: 'has space' }).success).toBe(false);
  });

  it('accepts a squareBatch title item without a title', () => {
    const item = { chatId, squareMid: `s${'4'.repeat(32)}`, ownMemberMid: `p${'5'.repeat(32)}` };
    expect(LineWorkerEventSchema.safeParse({ ...batch, titles: [item] }).success).toBe(true);
  });

  it('accepts a community envelope with m and p ids and rejects a Talk id or a Talk chat type', () => {
    expect(ArchiveInboundEnvelopeSchema.safeParse(envelope).success).toBe(true);
    expect(ArchiveInboundEnvelopeSchema.safeParse({ ...envelope, senderName: 'Synthetic Member' }).success).toBe(true);
    expect(ArchiveInboundEnvelopeSchema.safeParse({ ...envelope, chatId: `c${'1'.repeat(32)}` }).success).toBe(false);
    expect(ArchiveInboundEnvelopeSchema.safeParse({ ...envelope, senderId: `u${'2'.repeat(32)}` }).success).toBe(false);
    expect(ArchiveInboundEnvelopeSchema.safeParse({ ...envelope, chatType: 'group' }).success).toBe(false);
  });

  it('accepts a community envelope in InboundEnvelopeSchema and refuses Square ids in a Talk envelope', () => {
    expect(InboundEnvelopeSchema.safeParse(envelope).success).toBe(true);
    expect(InboundEnvelopeSchema.safeParse({ ...envelope, mentionIds: [`p${'3'.repeat(32)}`],
      text: '@A', mentionRanges: [{ start: 0, end: 2, userId: `p${'3'.repeat(32)}` }] }).success).toBe(true);
    expect(InboundEnvelopeSchema.safeParse({ ...envelope, mentionIds: [`u${'3'.repeat(32)}`] }).success).toBe(false);
    expect(InboundEnvelopeSchema.safeParse({ ...envelope, senderId: `u${'2'.repeat(32)}` }).success).toBe(false);
    const talk = { ...envelope, chatType: 'group', chatId: `c${'1'.repeat(32)}` };
    expect(InboundEnvelopeSchema.safeParse({ ...talk, senderId: `u${'2'.repeat(32)}` }).success).toBe(true);
    expect(InboundEnvelopeSchema.safeParse(talk).success).toBe(false);
    expect(TalkInboundEnvelopeSchema.safeParse(envelope).success).toBe(false);
  });

  it('accepts squareBatch with a null first token and bounds its arrays', () => {
    expect(LineWorkerEventSchema.safeParse(batch).success).toBe(true);
    expect(LineWorkerEventSchema.safeParse({ ...batch, tokenBefore: 'token-0' }).success).toBe(true);
    expect(LineWorkerEventSchema.safeParse({ ...batch, tokenAfter: null }).success).toBe(false);
    expect(LineWorkerEventSchema.safeParse({ ...batch, envelopes: [{ ...envelope, chatType: 'group' }] }).success).toBe(false);
    expect(LineWorkerEventSchema.safeParse({ ...batch, envelopes: Array.from({ length: SQUARE_BATCH_MAX_ENVELOPES + 1 }, () => envelope) }).success).toBe(false);
  });

  it('accepts ackSquareBatch and the new init fields only for DESKTOPWIN', () => {
    expect(LineWorkerCommandSchema.safeParse({ type: 'ackSquareBatch', ...binding, batchId: 'sq-1', tokenAfter: 'token-1' }).success).toBe(true);
    expect(LineWorkerCommandSchema.safeParse({ type: 'ackSquareBatch', ...binding, batchId: 'sq-1' }).success).toBe(false);
    const init = { type: 'init', ...binding, protocolVersion: 5, mode: 'MONITOR_ONLY', durableCursor: cursor };
    expect(LineWorkerCommandSchema.safeParse({ ...init, squareCursor: null, squareReceive: true }).success).toBe(true);
    expect(LineWorkerCommandSchema.safeParse({ ...init, squareCursor: 'token-1', squareReceive: false }).success).toBe(true);
    expect(LineWorkerCommandSchema.safeParse({ ...init, lineTransport: 'CHROMEOS', squareReceive: true }).success).toBe(false);
  });
});
