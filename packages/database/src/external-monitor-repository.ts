import { createHash, randomUUID } from 'node:crypto';
import { captureScheduleForward } from './schedule-forward-repository.js';
import { captureTaskTriggersSafely } from './agent-task-repository.js';
import { captureTodoSafely } from './todo-repository.js';
import { ContactDescriptorSchema, TalkInboundEnvelopeSchema, JsonValueSchema, normalizeNativePicturePath, type ContactDescriptor, type InboundEnvelope, type JsonValue } from '@line-agent/contracts';
import { Buffer } from 'node:buffer';
import type { Pool, PoolClient } from 'pg';
import { upsertLineContacts } from './name-resolution.js';
import { bridgeLiveMessage, bridgeNativeEnvelope, isRecalledNativeEnvelope, messageEditMarkerFromNative, messageEditMarkerFromRaw, nativeChatEventMids, type MessageEditMarker } from './content-bridge/index.js';
import { loadChatEventNames } from './content-bridge/chat-event-names.js';
import { ChatTypeSchema, NativeCatalogRecordSchema, NativeSourceEnvelopeSchema, NativeStickerMetadataSchema,
  NativeAttachmentDescriptorSchema, NativeConversationMetadataSchema, NativeDirectoryRowSchema, normalizeMentionRanges, redactSensitiveString, redactSensitiveText, storedTextForKind, type ChatType, type MentionRange, type NativeAttachmentDescriptor, type NativeCatalogRecord,
  type MessageContent, type NativeConversationMetadata, type NativeDirectoryRow, type NativeSourceEnvelope, type NativeStickerMetadata } from '@line-agent/contracts';

const MAX_OBSERVATIONS = 100;
const MAX_INITIAL_IMPORT_OBSERVATIONS = 2000;
const MAX_BATCH_BYTES = 1_048_576;
const MAX_INITIAL_IMPORT_BATCH_BYTES = 8 * 1024 * 1024;
const MAX_NATIVE_CATALOG_RECORDS = 1000;
const MAX_NATIVE_DIRECTORY_ROWS = 2000;
const MAX_NATIVE_CATALOG_PAGE_BYTES = 8 * 1024 * 1024;
const MAX_CURSOR_BYTES = 16_384;
const MAX_EXTERNAL_MENTION_RANGES = 32;
const MAX_EXTERNAL_MENTION_USER_ID_LENGTH = 128;

export interface ExternalObservation {
  observationId: string;
  canonicalMessageId: string | null;
  nativeConversationKind?: string;
  nativeConversationId?: string;
  nativeMessageId?: string | null;
  chatType: ChatType;
  chatId: string;
  conversationTitle?: string | null;
  nativeMetadata?: NativeConversationMetadata;
  nativeContentType?: number | null;
  senderId: string;
  senderName?: string;
  senderPicturePath?: string | null;
  mentionIds?: string[];
  mentionRanges?: unknown;
  nativePayload?: NativeSourceEnvelope;
  livePayload?: { raw: JsonValue; eventId?: string; contact?: ContactDescriptor; recovery?: {
    envelope: InboundEnvelope; controlEpoch: number; receiptMode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED'; sensitive: boolean;
  } };
  nativeStickerMetadata?: NativeStickerMetadata;
  attachments?: NativeAttachmentDescriptor[];
  kind: string;
  text: string | null;
  occurredAt: string;
}
export interface ExternalObservationBatch {
  accountId: string;
  sourceId: string;
  generation: number;
  expectedModeRevision: number;
  expectedCheckpoint: Record<string, unknown> | null;
  batchId: string;
  cursor: Record<string, unknown>;
  /** Tail repair preserves every checkpoint position except the tail marker. */
  tail?: { marker: Record<string, unknown> };
  observations: ExternalObservation[];
  /** Strict first-import pages fail and roll back if any row cannot be projected. */
  initialImport?: boolean;
  signal?: AbortSignal;
}

export type ExternalImportPurgeRootKind = 'primary_attachment' | 'primary_thumbnail' | 'secondary_chat_attachments';

/** One file that a purge must delete. `rootRef` is '' for the primary kinds and a jsonb text for the secondary kinds (migration 168). */
export interface ExternalImportPurgeFile {
  rootKind: ExternalImportPurgeRootKind;
  rootRef: string;
  relativePath: string;
}

/** A purge batch rolled back because a reference to its rows committed meanwhile. The runner retries the batch. */
export class ExternalImportPurgeBatchChangedError extends Error {
  readonly code = 'PURGE_BATCH_CHANGED';
  constructor() { super('PURGE_BATCH_CHANGED'); this.name = 'ExternalImportPurgeBatchChangedError'; }
}

export interface ExternalImportPurgeBegin {
  alreadyPurging: boolean;
  /** Messages that the purge will still delete (protected messages are not counted). */
  remainingMessages: number;
}

export interface ExternalImportPurgeBatch {
  /** True only after the PURGING source row is deleted. */
  done: boolean;
  removedRows: number;
  /** Pending slice of the file queue (oldest first). */
  files: ExternalImportPurgeFile[];
}

export interface ExternalBatchFence {
  expectedModeRevision: number;
  expectedCheckpoint: Record<string, unknown> | null;
}

export interface ExternalBatchResult {
  staged: number;
  projected: number;
  conflicts: number;
  replayed: boolean;
  changedMessages: ExternalChangedMessage[];
}

export interface ExternalChangedMessage {
  chatType: ChatType;
  chatId: string;
  messageId: string;
}

/** Projects a staged copy with the canonical source conversion. Caller owns the transaction and authority check. */
export async function projectStagedSourceObservation(client: PoolClient, input: {
  accountId: string; sourceId: string; generation: number; observation: ExternalObservation;
  origin: 'SYSTEM_LOGIN_LIVE' | 'SYSTEM_LOGIN_HISTORY' | 'EXTERNAL_MONITOR';
}): Promise<boolean> {
  const observation = input.observation;
  if (!observation.canonicalMessageId) return false;
  const changed = await upsertCanonicalLineMessage(client, input.accountId, input.sourceId, observation,
    input.origin === 'SYSTEM_LOGIN_LIVE' ? 'live' : 'history', input.origin === 'EXTERNAL_MONITOR');
  await client.query(`INSERT INTO message_source_provenance(account_id,message_id,source_id,generation,observation_id,origin,redacted)
    VALUES ($1,$2,$3,$4,$5,$6,true) ON CONFLICT(source_id,generation,observation_id)
    DO UPDATE SET origin=CASE WHEN message_source_provenance.origin='SYSTEM_LOGIN_LIVE'
      AND EXCLUDED.origin='SYSTEM_LOGIN_HISTORY' THEN message_source_provenance.origin ELSE EXCLUDED.origin END`,
  [input.accountId, observation.canonicalMessageId, input.sourceId, input.generation, observation.observationId, input.origin]);
  await client.query(`UPDATE external_source_observations SET status='PROJECTED'
    WHERE source_id=$1 AND generation=$2 AND observation_id=$3`, [input.sourceId, input.generation, observation.observationId]);
  return changed;
}

/** Login observations use the same source-copy table and canonical projector as monitor imports. */
export async function stageSystemLoginObservation(client: PoolClient, input: {
  accountId: string; sourceId: string; generation: number; batchId: string;
  origin: 'SYSTEM_LOGIN_LIVE' | 'SYSTEM_LOGIN_HISTORY'; observation: ExternalObservation; captureCanonicalExistence?: boolean;
}): Promise<{ changed: boolean; conflict: boolean; canonicalExisted?: boolean }> {
  let observation = normalizeObservation(input.observation);
  if (!observation.canonicalMessageId) return { changed: false, conflict: false };
  if (observation.livePayload?.recovery && observation.livePayload.recovery.envelope.accountId !== input.accountId) {
    throw new Error('Mismatched login recovery account');
  }
  let normalizedJson = stableJson(observation);
  let normalizedDigest = canonicalDigest(observation);
  const captureCanonicalExistence = async () => input.captureCanonicalExistence === true
    ? Boolean((await client.query('SELECT 1 FROM messages WHERE account_id=$1 AND message_id=$2',
      [input.accountId, observation.canonicalMessageId])).rowCount)
    : undefined;
  const inserted = await client.query(`INSERT INTO external_source_observations(source_id,account_id,generation,observation_id,batch_id,
      canonical_message_id,normalized_digest,normalized_payload,status)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'STAGED') ON CONFLICT(source_id,generation,observation_id) DO NOTHING RETURNING observation_id`,
  [input.sourceId, input.accountId, input.generation, observation.observationId, input.batchId,
    observation.canonicalMessageId, normalizedDigest, normalizedJson]);
  if (!inserted.rowCount) {
    const prior = await client.query<{ normalized_digest: string; status: string; canonical_message_id: string | null;
      normalized_payload: ExternalObservation }>(
      `SELECT normalized_digest,status,canonical_message_id,normalized_payload FROM external_source_observations
       WHERE source_id=$1 AND generation=$2 AND observation_id=$3 FOR UPDATE`,
    [input.sourceId, input.generation, observation.observationId]);
    const stored = prior.rows[0];
    if (!stored || stored.canonical_message_id !== observation.canonicalMessageId) return { changed: false, conflict: true };
    const firstRecovery = stored.normalized_payload.livePayload?.recovery;
    if (firstRecovery) {
      observation = normalizeObservation({ ...observation, livePayload: {
        ...(observation.livePayload ?? { raw: {} }), recovery: firstRecovery,
      } });
      normalizedJson = stableJson(observation);
      normalizedDigest = canonicalDigest(observation);
    }
    if (stored.normalized_digest !== normalizedDigest) {
      const previous = stored.normalized_payload;
      const stableLoginIdentity = stored.status === 'PROJECTED'
        && previous.nativeConversationKind === observation.nativeConversationKind
        && previous.nativeConversationId === observation.nativeConversationId
        && previous.nativeMessageId === observation.nativeMessageId
        && previous.chatType === observation.chatType && previous.chatId === observation.chatId
        && previous.senderId === observation.senderId && previous.occurredAt === observation.occurredAt;
      if (!stableLoginIdentity) return { changed: false, conflict: true };
      if (isLoginRecallObservation(previous) && !isLoginRecallObservation(observation)) {
        const canonicalExisted = await captureCanonicalExistence();
        return { changed: false, conflict: false,
          ...(input.captureCanonicalExistence === true ? { canonicalExisted: canonicalExisted === true } : {}) };
      }
      await client.query(`UPDATE external_source_observations SET batch_id=$4,canonical_message_id=$5,
        normalized_digest=$6,normalized_payload=$7::jsonb,conflict_reason=NULL
        WHERE source_id=$1 AND generation=$2 AND observation_id=$3`,
      [input.sourceId, input.generation, observation.observationId, input.batchId, observation.canonicalMessageId,
        normalizedDigest, normalizedJson]);
    } else if (stored.status === 'CONFLICT') return { changed: false, conflict: true };
    else if (stableJson({ mentionIds: stored.normalized_payload.mentionIds, mentionRanges: stored.normalized_payload.mentionRanges })
      !== stableJson({ mentionIds: observation.mentionIds, mentionRanges: observation.mentionRanges })) {
      await client.query(`UPDATE external_source_observations SET normalized_payload=$4::jsonb
        WHERE source_id=$1 AND generation=$2 AND observation_id=$3`,
      [input.sourceId, input.generation, observation.observationId, normalizedJson]);
    }
  }
  // The source observation row is locked above. Callers that need inserted/duplicate
  // accounting capture canonical existence here, before the shared projector locks it.
  const canonicalExisted = await captureCanonicalExistence();
  return { changed: await projectStagedSourceObservation(client, { ...input, observation }), conflict: false,
    ...(input.captureCanonicalExistence === true ? { canonicalExisted: canonicalExisted === true } : {}) };
}

export interface ExternalDirectPollInput {
  accountId: string;
  sourceId: string;
  generation: number;
  expectedModeRevision: number;
  expectedCheckpoint: Record<string, unknown> | null;
  batchId: string;
  cursor: Record<string, unknown>;
  forwardObservations: ExternalObservation[];
  tailObservations: ExternalObservation[];
  /** Complete round-tail key range plus every source row id in it; source-deleted detection runs only when present. */
  tailWindow?: ExternalTailWindow;
  /** At most 4 presence windows (one chat's current source row ids in a time range); source-deleted detection for that chat and range only. */
  presenceWindows?: ExternalPresenceWindow[];
  /** LINE's own per-chat unread counts (counts above zero only). When present, this account's conversations mirror it. */
  unreadCounts?: { entries: [string, number][] };
  /** True only after the first complete monitor polling round; startup catch-up pages remain archive-only. */
  dispatchEligible?: boolean;
  signal?: AbortSignal;
}

export interface ExternalMonitorAgentReceipt {
  sourceId: string;
  generation: number;
  observationId: string;
  monitoredAccountId: string;
  agentAccountId: string;
  modeRevision: number;
  adminBindingMid: string;
  adminBindingVersion: number;
  controlEpoch: number;
  chatType: 'direct' | 'group' | 'room';
  sourceChatId: string;
  targetChatId: string;
  senderId: string;
  messageId: string;
  observation: ExternalObservation;
}

/** Locks the durable origin and every authority row until admission commits. */
export class MonitorDispatchAuthorityError extends Error {}
export async function lockMonitorAgentReceipt(client: PoolClient, receipt: ExternalMonitorAgentReceipt): Promise<void> {
  const valid = await client.query(`SELECT r.observation FROM external_monitor_agent_receipts r
    JOIN line_accounts admin ON admin.account_id=r.monitored_account_id
    JOIN line_account_sources s ON s.account_id=admin.account_id AND s.source_id=admin.selected_source_id
      AND s.generation=admin.selected_source_generation
    JOIN line_accounts agent ON agent.account_id=r.agent_account_id
    JOIN account_administrators aa ON aa.agent_role='AGENT' AND aa.role='PRIMARY_ADMIN'
    JOIN account_administrator_versions av ON av.agent_role='AGENT'
    JOIN account_control ctl ON ctl.singleton=true
    WHERE r.source_id=$1 AND r.generation=$2 AND r.observation_id=$3 AND r.state IN ('pending','completed')
      AND r.agent_account_id=$4 AND r.control_epoch=$5 AND r.message_id=$6
      AND r.chat_type=$7 AND r.source_chat_id=$8 AND r.target_chat_id=$9 AND r.sender_id=$10
      AND r.monitored_account_id=$11 AND r.mode_revision=$12 AND r.admin_binding_mid=$13 AND r.admin_binding_version=$14
      AND s.source_id=r.source_id AND s.generation=r.generation AND s.state='ACTIVE'
      AND admin.connection_mode='EXTERNAL_MONITOR' AND admin.source_transition_state='STABLE'
      AND admin.product_role='PRIMARY_ADMIN' AND admin.mode_revision=r.mode_revision
      AND s.admin_binding_account_id=agent.account_id AND s.admin_binding_mid=r.admin_binding_mid
      AND s.admin_binding_version::bigint=r.admin_binding_version AND av.version::bigint=r.admin_binding_version
      AND admin.own_mid=r.admin_binding_mid AND aa.user_id=r.admin_binding_mid
      AND agent.product_role='AGENT' AND agent.mode='ACTIVE_CONTROL'
      AND ctl.control_epoch=r.control_epoch AND r.sender_id<>agent.own_mid
      AND ((r.chat_type='direct' AND r.source_chat_id=agent.own_mid AND r.target_chat_id=admin.own_mid)
        OR (r.chat_type IN ('group','room') AND r.source_chat_id=r.target_chat_id AND EXISTS (
          SELECT 1 FROM conversations c JOIN conversation_members cm USING(account_id,chat_type,chat_id)
          WHERE c.account_id=agent.account_id AND c.chat_type=r.chat_type AND c.chat_id=r.target_chat_id
            AND cm.member_id=agent.own_mid)))
    FOR SHARE OF r,admin,s,agent,aa,av,ctl`,
  [receipt.sourceId,receipt.generation,receipt.observationId,receipt.agentAccountId,receipt.controlEpoch,receipt.messageId,
    receipt.chatType,receipt.sourceChatId,receipt.targetChatId,receipt.senderId,receipt.monitoredAccountId,
    receipt.modeRevision,receipt.adminBindingMid,receipt.adminBindingVersion]);
  if (valid.rowCount !== 1 || stableJson(valid.rows[0].observation) !== stableJson(receipt.observation)) {
    throw new MonitorDispatchAuthorityError('Stale monitor dispatch authority');
  }
  if (receipt.chatType !== 'direct') {
    const member = await client.query(`SELECT cm.member_id FROM conversation_members cm JOIN line_accounts agent
      ON agent.account_id=cm.account_id AND agent.own_mid=cm.member_id
      WHERE cm.account_id=$1 AND cm.chat_type=$2 AND cm.chat_id=$3 FOR SHARE OF cm`,
    [receipt.agentAccountId,receipt.chatType,receipt.targetChatId]);
    if (member.rowCount !== 1) throw new MonitorDispatchAuthorityError('Stale monitor membership');
  }
}

export async function lockMonitorRouteReceipt(client: PoolClient, accountId: string, messageId: string): Promise<boolean> {
  const found = await client.query<{ receipt: ExternalMonitorAgentReceipt }>(`SELECT jsonb_build_object(
    'sourceId',r.source_id,'generation',r.generation,'observationId',r.observation_id,
    'monitoredAccountId',r.monitored_account_id,'agentAccountId',r.agent_account_id,'modeRevision',r.mode_revision,
    'adminBindingMid',r.admin_binding_mid,'adminBindingVersion',r.admin_binding_version,'controlEpoch',r.control_epoch,
    'chatType',r.chat_type,'sourceChatId',r.source_chat_id,'targetChatId',r.target_chat_id,'senderId',r.sender_id,
    'messageId',r.message_id,'observation',r.observation) receipt
    FROM message_routes route JOIN external_monitor_agent_receipts r ON r.source_id=route.monitor_source_id
      AND r.generation=route.monitor_generation AND r.observation_id=route.monitor_observation_id
    WHERE route.account_id=$1 AND route.message_id=$2`,[accountId,messageId]);
  if (found.rows[0]) {
    try { await lockMonitorAgentReceipt(client,found.rows[0].receipt); }
    catch(error) { if(error instanceof MonitorDispatchAuthorityError) return false; throw error; }
  }
  else if ((await client.query(`SELECT 1 FROM message_routes WHERE account_id=$1 AND message_id=$2
    AND monitor_origin AND effect_applied_at IS NULL AND action IN ('stop','new','status')`,[accountId,messageId])).rowCount) {
    return false;
  }
  return true;
}

/** A monitor mirror has native history provenance; the separate receipt authorizes execution. */
export async function projectMonitorAgentReceipt(client: PoolClient, receipt: ExternalMonitorAgentReceipt,
  envelope: InboundEnvelope): Promise<void> {
  const prior = await client.query('SELECT 1 FROM messages WHERE account_id=$1 AND message_id=$2 FOR UPDATE',
    [receipt.agentAccountId,receipt.messageId]);
  if (prior.rowCount) return; // Never weaken authoritative live content or a previous mirror.
  const { conversationTitle: _sourceTitle, ...observation } = receipt.observation;
  // The mirror belongs to the Agent account. A purge never deletes it, so it carries no created_by_source_id.
  await upsertCanonicalLineMessage(client, receipt.agentAccountId, receipt.sourceId, {
    ...observation, chatId: receipt.targetChatId,
    text: envelope.text, mentionIds: envelope.mentionIds, mentionRanges: envelope.mentionRanges,
  }, 'history', true, false);
}

export interface ExternalTailCursor { createdTime: string; id: string }
export interface ExternalTailWindow {
  upper: ExternalTailCursor;
  /** Oldest tail row key when the tail is full; null means the range extends to the start of the table. */
  lower: ExternalTailCursor | null;
  ids: string[];
}
export interface ExternalPresenceWindow {
  chatId: string;
  upper: ExternalTailCursor;
  /** Exclusive lower time bound in epoch milliseconds. */
  lowerTime: string;
  ids: string[];
}

export interface ExternalDirectPollResult extends ExternalBatchResult {
  tailRepaired: number;
  /** Diagnostic count only: rows the presence windows found missing but the mass-missing guard left unmarked. */
  presenceGuardedMissing?: number;
  /** Conversations whose unread_count changed to mirror LINE. */
  unreadChanged: number;
  /** Newly committed monitor receipts, returned after the same transaction commits the checkpoint. */
  dispatchReceipts: ExternalMonitorAgentReceipt[];
}

function normalizeUnreadCounts(value: { entries: [string, number][] } | undefined): [string, number][] | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.entries) || value.entries.length > 2000) {
    throw new Error('Invalid external unread counts');
  }
  const seen = new Set<string>();
  const entries: [string, number][] = [];
  for (const entry of value.entries as unknown[]) {
    if (!Array.isArray(entry) || entry.length !== 2) throw new Error('Invalid external unread counts');
    const [chatId, count] = entry as [unknown, unknown];
    if (typeof chatId !== 'string' || !chatId || chatId.length > 512 || seen.has(chatId)
      || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > 1_000_000) {
      throw new Error('Invalid external unread counts');
    }
    seen.add(chatId);
    entries.push([chatId, count]);
  }
  return entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

export interface ExternalInitialImportState {
  sourceId: string;
  generation: number;
  initialImportComplete: boolean;
  committedCount: string;
  highWater: Record<string, unknown> | null;
  eligibleCount: string | null;
  snapshotDigest: string | null;
  schemaVersion: string | null;
  sourceIdentityDigest: string;
  cursor: Record<string, unknown>;
}

export interface NativeDirectoryPageResult {
  contacts: number;
  contactsChanged: number;
  conversationsChanged: number;
}

export interface NativeCatalogPageResult {
  stored: number;
  changed: number;
  replayed: boolean;
}

function digest(value: string): string { return createHash('sha256').update(value, 'utf8').digest('hex'); }
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
function requiredText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`Invalid external observation ${label}`);
  return value;
}
function normalizeObservation(value: ExternalObservation): ExternalObservation {
  const observationId = requiredText(value.observationId, 'id', 512);
  if (value.canonicalMessageId !== null) requiredText(value.canonicalMessageId, 'canonical message ID', 512);
  if (!ChatTypeSchema.safeParse(value.chatType).success) throw new Error('Invalid external observation chat type');
  const chatId = requiredText(value.chatId, 'chat ID', 512);
  const senderId = value.senderId === '' ? '' : requiredText(value.senderId, 'sender ID', 512);
  const kind = requiredText(value.kind, 'kind', 64);
  const nativeConversationKind = requiredText(value.nativeConversationKind ?? value.chatType, 'native conversation kind', 64);
  const nativeConversationId = requiredText(value.nativeConversationId ?? value.chatId, 'native conversation ID', 512);
  const suppliedNativeMessageId = value.nativeMessageId ?? null;
  if (value.nativeMessageId !== undefined && value.canonicalMessageId !== null && value.canonicalMessageId !== value.nativeMessageId) {
    throw new Error('Conflicting external native message IDs');
  }
  const nativeMessageId = suppliedNativeMessageId === null ? null
    : requiredText(suppliedNativeMessageId, 'native message ID', 512);
  const legacyMessageId = value.canonicalMessageId === null ? null : requiredText(value.canonicalMessageId, 'canonical message ID', 512);
  const conversationTitle = value.conversationTitle === undefined || value.conversationTitle === null ? null
    : typeof value.conversationTitle === 'string' && value.conversationTitle.length <= 256 ? value.conversationTitle
      : (() => { throw new Error('Invalid external observation conversation title'); })();
  const nativeMetadata = value.nativeMetadata === undefined ? undefined : NativeConversationMetadataSchema.parse(value.nativeMetadata);
  const nativePayload = value.nativePayload === undefined ? undefined : NativeSourceEnvelopeSchema.parse(value.nativePayload);
  if (nativePayload && nativePayload.table !== '_message') throw new Error('Invalid external native message payload table');
  const livePayload = value.livePayload === undefined ? undefined : (() => {
    if (!value.livePayload || typeof value.livePayload !== 'object' || Array.isArray(value.livePayload)) throw new Error('Invalid login live payload');
    const raw = JsonValueSchema.parse(value.livePayload.raw);
    const serializedBytes = Buffer.byteLength(JSON.stringify(raw), 'utf8');
    if (serializedBytes > 256 * 1024) throw new Error('Login live payload exceeds size limit');
    const contact = value.livePayload.contact === undefined ? undefined : ContactDescriptorSchema.parse(value.livePayload.contact);
    const eventId = value.livePayload.eventId === undefined ? undefined : requiredText(value.livePayload.eventId, 'login event ID', 512);
    const recovery = value.livePayload.recovery === undefined ? undefined : (() => {
      const candidate = value.livePayload!.recovery;
      if (!candidate || !Number.isSafeInteger(candidate.controlEpoch) || candidate.controlEpoch < 0
        || !['ACTIVE_CONTROL', 'MONITOR_ONLY', 'PAUSED'].includes(candidate.receiptMode) || typeof candidate.sensitive !== 'boolean') {
        throw new Error('Invalid login recovery receipt');
      }
      // External monitoring is Talk only: a community envelope is refused by this schema.
      const envelope = TalkInboundEnvelopeSchema.parse(candidate.envelope);
      if (envelope.ingestion.source !== 'live' || envelope.messageId !== (nativeMessageId ?? legacyMessageId)
        || envelope.chatType !== value.chatType || envelope.chatId !== value.chatId || envelope.senderId !== value.senderId) {
        throw new Error('Mismatched login recovery envelope');
      }
      if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') > 256 * 1024) throw new Error('Login recovery envelope exceeds size limit');
      return { envelope, controlEpoch: candidate.controlEpoch, receiptMode: candidate.receiptMode, sensitive: candidate.sensitive };
    })();
    return { raw, ...(eventId === undefined ? {} : { eventId }), ...(contact === undefined ? {} : { contact }),
      ...(recovery === undefined ? {} : { recovery }) };
  })();
  const nativeStickerMetadata = value.nativeStickerMetadata === undefined ? undefined
    : NativeStickerMetadataSchema.safeParse(value.nativeStickerMetadata).success
      ? NativeStickerMetadataSchema.parse(value.nativeStickerMetadata) : undefined;
  const attachments = value.attachments === undefined ? undefined
    : Array.isArray(value.attachments) && value.attachments.length <= 32
      ? value.attachments.map((item) => {
        const descriptor = NativeAttachmentDescriptorSchema.parse(item);
        // Same secret rules as the live path (name/mimeType), applied before the digest.
        return { ...descriptor,
          name: descriptor.name === null || descriptor.name === undefined ? descriptor.name : redactSensitiveString(descriptor.name),
          mimeType: descriptor.mimeType === null || descriptor.mimeType === undefined ? descriptor.mimeType : redactSensitiveString(descriptor.mimeType) };
      })
      : (() => { throw new Error('Invalid external native attachment descriptors'); })();
  const senderName = typeof value.senderName === 'string' && value.senderName.trim().length > 0 && value.senderName.length <= 256 && !value.senderName.includes('\0')
    ? value.senderName : undefined;
  const senderPicturePath = normalizeNativePicturePath(value.senderPicturePath);
  if (value.nativeContentType !== undefined && value.nativeContentType !== null
    && (!Number.isSafeInteger(value.nativeContentType) || value.nativeContentType < 0)) throw new Error('Invalid external observation native content type');
  if (value.text !== null && typeof value.text !== 'string') throw new Error('Invalid external observation text');
  const date = new Date(value.occurredAt);
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid external observation timestamp');
  const sourceText = value.text?.replace(/\0/gu, '\uFFFD') ?? null;
  // Shared storage contract (packages/contracts redaction.ts): in-place secret replacement with
  // recomputed mention ranges, and a text body only for kind 'text'.
  const sourceRanges = normalizeExternalMentionRanges(sourceText, value.mentionRanges);
  const redaction = sourceText === null ? null : redactSensitiveText(sourceText, sourceRanges ?? []);
  const text = storedTextForKind(kind, redaction?.text ?? null);
  const mentionRanges = sourceRanges === undefined ? undefined
    : text === null ? [] : normalizeMentionRanges(text, redaction!.mentionRanges);
  const mentionIds = value.mentionIds === undefined ? undefined : (() => {
    if (!Array.isArray(value.mentionIds) || value.mentionIds.length > 128
      || value.mentionIds.some((id) => typeof id !== 'string' || !id || id.length > 512)) {
      throw new Error('Invalid external observation mention IDs');
    }
    return [...new Set(value.mentionIds)];
  })();
  return { observationId, canonicalMessageId: nativeMessageId ?? (legacyMessageId
    ? externalArchiveKey(nativeConversationKind, nativeConversationId, legacyMessageId) : null),
    nativeConversationKind, nativeConversationId, nativeMessageId: nativeMessageId ?? legacyMessageId,
    chatType: value.chatType, chatId, conversationTitle, ...(nativeMetadata === undefined ? {} : { nativeMetadata }),
    nativeContentType: value.nativeContentType ?? null, senderId, ...(senderName === undefined ? {} : { senderName }),
    ...(senderPicturePath === null ? {} : { senderPicturePath }),
    ...(mentionIds === undefined ? {} : { mentionIds }),
    ...(mentionRanges === undefined ? {} : { mentionRanges }), ...(nativePayload === undefined ? {} : { nativePayload }),
    ...(livePayload === undefined ? {} : { livePayload }),
    ...(nativeStickerMetadata === undefined ? {} : { nativeStickerMetadata }), ...(attachments === undefined ? {} : { attachments }),
    kind, text, occurredAt: date.toISOString() };
}

function normalizeExternalMentionRanges(sourceText: string | null, value: unknown): MentionRange[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_EXTERNAL_MENTION_RANGES) return undefined;
  const sourceRanges = normalizeMentionRanges(sourceText, value);
  if (sourceRanges.length !== value.length || sourceRanges.some((range) => range.userId.length > MAX_EXTERNAL_MENTION_USER_ID_LENGTH)) return undefined;
  return sourceRanges;
}

function externalArchiveKey(conversationKind: string, conversationId: string, messageId: string): string {
  const hash = createHash('sha256');
  for (const value of ['official-line-db', conversationKind, conversationId, messageId]) {
    const bytes = Buffer.from(value, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    hash.update(length).update(bytes);
  }
  return `ext1:${hash.digest('hex')}`;
}
function canonicalDigest(observation: ExternalObservation): string {
  return digest(stableJson({ messageId: observation.canonicalMessageId, chatType: observation.chatType, chatId: observation.chatId,
    conversationTitle: observation.conversationTitle, nativeMetadata: observation.nativeMetadata,
    nativeContentType: observation.nativeContentType, senderId: observation.senderId, kind: observation.kind,
    ...(observation.nativePayload === undefined ? {} : { nativeSourceDigest: observation.nativePayload.sourceDigest }),
    ...(observation.livePayload === undefined ? {} : { livePayload: observation.livePayload }),
    ...(observation.nativeStickerMetadata === undefined ? {} : { nativeStickerMetadata: observation.nativeStickerMetadata }),
    ...(observation.attachments === undefined ? {} : { attachments: observation.attachments }),
    text: observation.text, occurredAt: observation.occurredAt }));
}

function isLineInt64(id: string): boolean {
  return /^(?:0|[1-9][0-9]{0,18})$/.test(id) && BigInt(id) <= 9223372036854775807n;
}

function hasNativeLineMessageIdentity(observation: ExternalObservation): boolean {
  return observation.nativeMessageId !== undefined && observation.nativeMessageId !== null
    && observation.canonicalMessageId === observation.nativeMessageId
    && isLineInt64(observation.nativeMessageId);
}

// PC LINE local row of a message that is still sending; the real row comes with the LINE id.
function isLocalSendingRow(observation: ExternalObservation): boolean {
  return observation.nativePayload !== undefined
    && (observation.chatType === 'direct' || observation.chatType === 'group' || observation.chatType === 'room')
    && typeof observation.nativeMessageId === 'string' && !isLineInt64(observation.nativeMessageId);
}

function isLoginRecallObservation(observation: ExternalObservation): boolean {
  if (observation.nativePayload && isRecalledNativeEnvelope(observation.nativePayload)) return true;
  if (!observation.livePayload) return false;
  return bridgeLiveMessage({ raw: observation.livePayload.raw, contact: observation.livePayload.contact })?.content?.type === 'unsent';
}

/**
 * An unchanged source digest keeps the stored envelope (Layer 1 is write-once per source row). The one exception: a
 * stored `dpapi` envelope is replaced by the same row's `plain` envelope even when the digest is equal, so the
 * bridge can read it.
 */
function keepsStoredEnvelope(stored: NativeSourceEnvelope | undefined, incoming: NativeSourceEnvelope): stored is NativeSourceEnvelope {
  return stored !== undefined && stored.sourceDigest === incoming.sourceDigest
    && !(stored.encoding === 'dpapi' && incoming.encoding === 'plain');
}

function mergeStoredNativeFields(incoming: ExternalObservation, stored: ExternalObservation | null | undefined,
  archivedNativePayload?: unknown): ExternalObservation {
  const archivedParsed = NativeSourceEnvelopeSchema.safeParse(archivedNativePayload);
  const archived = archivedParsed.success && archivedParsed.data.table === '_message' ? archivedParsed.data : undefined;
  const prior = stored?.nativePayload;
  let nativePayload = incoming.nativePayload;
  if (incoming.nativePayload) {
    if (keepsStoredEnvelope(archived, incoming.nativePayload)) nativePayload = archived;
    else if (keepsStoredEnvelope(prior, incoming.nativePayload)) nativePayload = prior;
  } else nativePayload = archived ?? prior;
  const nativeStickerMetadata = incoming.nativeStickerMetadata ?? stored?.nativeStickerMetadata;
  const attachments = mergeAttachmentDescriptors(incoming.attachments, stored?.attachments);
  return { ...incoming, ...(nativePayload === undefined ? {} : { nativePayload }),
    ...(nativeStickerMetadata === undefined ? {} : { nativeStickerMetadata }), ...(attachments === undefined ? {} : { attachments }) };
}

function mergeAttachmentDescriptors(incoming: ExternalObservation['attachments'], stored: ExternalObservation['attachments']) {
  if (incoming === undefined) return stored;
  const storedById = new Map((stored ?? []).map((item) => [item.id, item]));
  const merged = new Map((stored ?? []).map((item) => [item.id, item]));
  for (const item of incoming) {
    const prior = storedById.get(item.id);
    merged.set(item.id, prior ? { ...prior, ...item,
      name: item.name ?? prior.name, mimeType: item.mimeType ?? prior.mimeType,
      sizeBytes: item.sizeBytes ?? prior.sizeBytes, expiresAt: item.expiresAt ?? prior.expiresAt } : item);
  }
  return [...merged.values()];
}

function nativeFieldsDiffer(left: ExternalObservation | null | undefined, right: ExternalObservation): boolean {
  return stableJson(left?.nativePayload ?? null) !== stableJson(right.nativePayload ?? null)
    || stableJson(left?.nativeStickerMetadata ?? null) !== stableJson(right.nativeStickerMetadata ?? null)
    || stableJson(left?.attachments ?? null) !== stableJson(right.attachments ?? null);
}

export class ExternalMonitorRepository {
  private pendingImportAcquisitions = 0;
  constructor(private readonly pool: Pool) {}

  async listAgentMessageAliases(input: { accountId: string; messageIds: readonly string[]; direction: 'monitor' | 'agent' }): Promise<Array<{
    monitoredAccountId: string; agentAccountId: string; chatType: 'direct' | 'group' | 'room'; sourceChatId: string;
    targetChatId: string; messageId: string;
  }>> {
    if (!input.messageIds.length) return [];
    const rows = await this.pool.query<{ monitored_account_id: string; agent_account_id: string;
      chat_type: 'direct' | 'group' | 'room'; source_chat_id: string; target_chat_id: string; message_id: string }>(
      `SELECT DISTINCT r.monitored_account_id,r.agent_account_id,r.chat_type,r.source_chat_id,r.target_chat_id,r.message_id
       FROM external_monitor_agent_receipts r
       JOIN line_accounts admin ON admin.account_id=r.monitored_account_id
       JOIN line_account_sources s ON s.account_id=admin.account_id AND s.source_id=admin.selected_source_id
         AND s.generation=admin.selected_source_generation
       JOIN line_accounts agent ON agent.account_id=r.agent_account_id
       JOIN account_administrators aa ON aa.agent_role='AGENT' AND aa.role='PRIMARY_ADMIN'
       JOIN account_administrator_versions av ON av.agent_role='AGENT'
       JOIN account_control ctl ON ctl.singleton=true
       WHERE ${input.direction === 'monitor' ? 'r.monitored_account_id' : 'r.agent_account_id'}=$1
         AND r.message_id=ANY($2::text[]) AND r.state<>'cancelled'
         AND s.source_id=r.source_id AND s.generation=r.generation AND s.state='ACTIVE'
         AND admin.connection_mode='EXTERNAL_MONITOR' AND admin.source_transition_state='STABLE'
         AND admin.product_role='PRIMARY_ADMIN' AND admin.mode_revision=r.mode_revision
         AND s.admin_binding_account_id=agent.account_id AND s.admin_binding_mid=r.admin_binding_mid
         AND s.admin_binding_version::bigint=r.admin_binding_version AND av.version::bigint=r.admin_binding_version
         AND admin.own_mid=r.admin_binding_mid AND aa.user_id=r.admin_binding_mid
         AND agent.product_role='AGENT' AND agent.mode='ACTIVE_CONTROL'
         AND ctl.control_epoch=r.control_epoch AND r.sender_id<>agent.own_mid
         AND ((r.chat_type='direct' AND r.source_chat_id=agent.own_mid AND r.target_chat_id=admin.own_mid)
           OR (r.chat_type IN ('group','room') AND r.source_chat_id=r.target_chat_id AND EXISTS (
             SELECT 1 FROM conversation_members cm WHERE cm.account_id=agent.account_id AND cm.chat_type=r.chat_type
               AND cm.chat_id=r.target_chat_id AND cm.member_id=agent.own_mid)))`,[input.accountId,input.messageIds.slice(0,1000)]);
    return rows.rows.map((r) => ({ monitoredAccountId:r.monitored_account_id,agentAccountId:r.agent_account_id,
      chatType:r.chat_type,sourceChatId:r.source_chat_id,targetChatId:r.target_chat_id,messageId:r.message_id }));
  }

  async listPendingAgentDispatchReceipts(agentAccountId: string, limit = 50): Promise<ExternalMonitorAgentReceipt[]> {
    requiredText(agentAccountId, 'Agent account ID', 512);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid monitor dispatch receipt limit');
    return this.withImportOperation(undefined, true, async (client) => {
      await client.query(`UPDATE external_monitor_agent_receipts r SET state='cancelled'
        WHERE r.agent_account_id=$1 AND r.state='pending' AND NOT EXISTS (
          SELECT 1 FROM line_accounts admin JOIN line_account_sources s
            ON s.account_id=admin.account_id AND s.source_id=admin.selected_source_id AND s.generation=admin.selected_source_generation
          JOIN line_accounts agent ON agent.account_id=s.admin_binding_account_id
          JOIN account_administrators current_admin ON current_admin.agent_role='AGENT' AND current_admin.role='PRIMARY_ADMIN'
          JOIN account_administrator_versions av ON av.agent_role='AGENT'
          JOIN account_control ctl ON ctl.singleton=true
          WHERE admin.account_id=r.monitored_account_id AND s.source_id=r.source_id AND s.generation=r.generation
            AND s.state='ACTIVE' AND admin.connection_mode='EXTERNAL_MONITOR' AND admin.source_transition_state='STABLE'
            AND admin.mode_revision=r.mode_revision AND admin.product_role='PRIMARY_ADMIN'
            AND s.admin_binding_account_id=r.agent_account_id AND s.admin_binding_mid=r.admin_binding_mid
            AND s.admin_binding_version::bigint=r.admin_binding_version AND agent.product_role='AGENT'
            AND admin.own_mid=r.admin_binding_mid AND current_admin.user_id=r.admin_binding_mid
            AND av.version::bigint=r.admin_binding_version AND r.sender_id<>agent.own_mid
            AND agent.mode='ACTIVE_CONTROL' AND ctl.control_epoch=r.control_epoch
            AND ((r.chat_type='direct' AND r.source_chat_id=agent.own_mid AND r.target_chat_id=admin.own_mid)
              OR (r.chat_type IN ('group','room') AND r.source_chat_id=r.target_chat_id AND EXISTS (
                SELECT 1 FROM conversations c JOIN conversation_members cm
                  ON cm.account_id=c.account_id AND cm.chat_type=c.chat_type AND cm.chat_id=c.chat_id
                WHERE c.account_id=agent.account_id AND c.chat_type=r.chat_type AND c.chat_id=r.target_chat_id
                  AND cm.member_id=agent.own_mid))))`, [agentAccountId]);
      const result = await client.query<{ source_id: string; generation: string; observation_id: string;
        monitored_account_id: string; agent_account_id: string; mode_revision: string; admin_binding_mid: string;
        admin_binding_version: string; control_epoch: string; chat_type: ExternalMonitorAgentReceipt['chatType'];
        source_chat_id: string; target_chat_id: string; sender_id: string; message_id: string; observation: ExternalObservation }>(
        `SELECT r.source_id,r.generation,r.observation_id,r.monitored_account_id,r.agent_account_id,r.mode_revision,
          r.admin_binding_mid,r.admin_binding_version,r.control_epoch,r.chat_type,r.source_chat_id,r.target_chat_id,
          r.sender_id,r.message_id,r.observation FROM external_monitor_agent_receipts r
         WHERE r.agent_account_id=$1 AND r.state='pending'
         ORDER BY r.created_at,r.source_id,r.observation_id LIMIT $2 FOR UPDATE`, [agentAccountId, limit]);
      return result.rows.map((row) => ({ sourceId: row.source_id, generation: Number(row.generation), observationId: row.observation_id,
        monitoredAccountId: row.monitored_account_id, agentAccountId: row.agent_account_id, modeRevision: Number(row.mode_revision),
        adminBindingMid: row.admin_binding_mid, adminBindingVersion: Number(row.admin_binding_version),
        controlEpoch: Number(row.control_epoch), chatType: row.chat_type, sourceChatId: row.source_chat_id,
        targetChatId: row.target_chat_id, senderId: row.sender_id, messageId: row.message_id, observation: row.observation }));
    });
  }

  async finishAgentDispatchReceipt(receipt: Pick<ExternalMonitorAgentReceipt, 'sourceId' | 'generation' | 'observationId'>): Promise<boolean> {
    const result = await this.pool.query(`UPDATE external_monitor_agent_receipts SET state='completed',completed_at=now()
      WHERE source_id=$1 AND generation=$2 AND observation_id=$3 AND state='pending'`,
    [receipt.sourceId, receipt.generation, receipt.observationId]);
    return result.rowCount === 1;
  }

  private async withImportOperation<T>(signal: AbortSignal | undefined, transaction: boolean,
    operation: (client: PoolClient) => Promise<T>, enforceDeadline = true): Promise<T> {
    if (signal?.aborted) throw new Error('External import database operation cancelled');
    if (this.pendingImportAcquisitions >= 2) throw new Error('External import database admission limit exceeded');
    let connection: PoolClient | undefined;
    let released = false;
    let stopped = false;
    const release = (destroy = false) => {
      if (!connection || released) return;
      released = true;
      connection.release(destroy);
    };
    let rejectStop!: (error: Error) => void;
    const stoppedPromise = new Promise<never>((_resolve, reject) => { rejectStop = reject; });
    const stop = (message: string) => {
      if (stopped) return;
      stopped = true;
      release(true);
      rejectStop(new Error(message));
    };
    const onAbort = () => stop('External import database operation cancelled');
    signal?.addEventListener('abort', onAbort, { once: true });
    const timeout = enforceDeadline ? setTimeout(() => stop('External import database operation deadline exceeded'), 15_000) : undefined;
    this.pendingImportAcquisitions += 1;
    let acquisitionSettled = false;
    const acquisition = Promise.resolve().then(() => this.pool.connect()).then((client) => {
      acquisitionSettled = true;
      this.pendingImportAcquisitions -= 1;
      connection = client;
      if (stopped) release(true);
      return client;
    }, (error: unknown) => {
      acquisitionSettled = true;
      this.pendingImportAcquisitions -= 1;
      throw error;
    });
    let boundedClient: PoolClient | undefined;
    try {
      const acquired = await Promise.race([acquisition, stoppedPromise]);
      boundedClient = new Proxy(acquired, { get(target, property) {
        if (property === 'query') return (...args: Parameters<PoolClient['query']>) => Promise.race([
          Reflect.apply(target.query, target, args), stoppedPromise,
        ]);
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      } }) as PoolClient;
      if (transaction) {
        await boundedClient.query('BEGIN');
        await boundedClient.query(enforceDeadline ? "SET LOCAL statement_timeout = '12000ms'" : 'SET LOCAL statement_timeout = 0');
        await boundedClient.query("SET LOCAL lock_timeout = '4000ms'");
      }
      const result = await operation(boundedClient);
      if (signal?.aborted) throw new Error('External import database operation cancelled');
      if (transaction) await boundedClient.query('COMMIT');
      if (signal?.aborted) throw new Error('External import database operation cancelled');
      return result;
    } catch (error) {
      if (transaction && boundedClient && !stopped) {
        try { await boundedClient.query('ROLLBACK'); }
        catch { stopped = true; }
      }
      throw error;
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
      release(stopped || signal?.aborted === true);
      if (!acquisitionSettled) void acquisition.then(() => release(true), () => undefined);
    }
  }

  /** Read the selected source's current CAS values before asking its reader for another bounded page. */
  async readBatchFence(input: { accountId: string; sourceId: string; generation: number; signal?: AbortSignal }): Promise<ExternalBatchFence> {
    requiredText(input.accountId, 'account ID', 512);
    requiredText(input.sourceId, 'source ID', 64);
    if (!Number.isSafeInteger(input.generation) || input.generation < 1) throw new Error('Invalid external source generation');
    return this.withImportOperation(input.signal, false, async (client) => {
    const result = await client.query<{ mode_revision: string; cursor: Record<string, unknown> | null;
      own_mid: string | null; verified_account_mid: string; source_state: string; product_role: string | null;
      transition_state: string; connection_mode: string; admin_binding_account_id: string | null;
      admin_binding_mid: string | null; admin_binding_version: string | null; agent_role: string | null;
      current_admin_mid: string | null; current_admin_version: string | null }>(
      `SELECT a.mode_revision,c.cursor,a.own_mid,s.verified_account_mid,s.state AS source_state,a.product_role,
        a.source_transition_state AS transition_state,a.connection_mode,s.admin_binding_account_id,
        s.admin_binding_mid,s.admin_binding_version,agent.product_role AS agent_role,
        admin.user_id AS current_admin_mid,av.version AS current_admin_version
       FROM line_accounts a JOIN line_account_sources s
        ON s.account_id=a.account_id AND s.source_id=a.selected_source_id AND s.generation=a.selected_source_generation
       LEFT JOIN external_source_checkpoints c ON c.source_id=s.source_id AND c.account_id=a.account_id AND c.generation=s.generation
       JOIN line_accounts agent ON agent.account_id=s.admin_binding_account_id
       JOIN account_administrators admin ON admin.agent_role='AGENT' AND admin.role='PRIMARY_ADMIN'
       JOIN account_administrator_versions av ON av.agent_role='AGENT'
       WHERE a.account_id=$1 AND s.source_id=$2 AND s.generation=$3 AND s.source_type='EXTERNAL_MONITOR'`,
      [input.accountId, input.sourceId, input.generation]);
    const row = result.rows[0] ?? await noAgentAuthority(client, input.accountId, input.sourceId, input.generation);
    if (!row || row.source_state !== 'ACTIVE' || row.own_mid !== row.verified_account_mid
      || row.product_role !== 'PRIMARY_ADMIN' || row.transition_state !== 'STABLE' || row.connection_mode !== 'EXTERNAL_MONITOR'
      || !row.admin_binding_account_id || !row.admin_binding_mid || !row.admin_binding_version || row.agent_role !== 'AGENT'
      || row.admin_binding_mid !== row.own_mid || row.current_admin_mid !== row.admin_binding_mid
      || Number(row.current_admin_version) !== Number(row.admin_binding_version)) {
      throw new Error('External source authority is stale');
    }
    return { expectedModeRevision: Number(row.mode_revision), expectedCheckpoint: row.cursor };
    });
  }

  async bindVerifiedExternalSource(input: { accountId: string; ownMid: string; sourceIdentity?: string;
    sourceIdentityDigest?: string; initialImport?: { snapshotDigest: string; schemaVersion: string;
      highWater: Record<string, unknown> | null; eligibleCount: string | null }; signal?: AbortSignal }): Promise<{
    sourceId: string; generation: number; modeRevision: number;
  }> {
    requiredText(input.accountId, 'account ID', 512);
    requiredText(input.ownMid, 'verified LINE MID', 512);
    if ((input.sourceIdentity === undefined) === (input.sourceIdentityDigest === undefined)) throw new Error('External source identity is required');
    const sourceIdentity = input.sourceIdentity === undefined ? null : requiredText(input.sourceIdentity, 'source identity', 4096);
    if (input.sourceIdentityDigest !== undefined && !/^[a-f0-9]{64}$/.test(input.sourceIdentityDigest)) throw new Error('Invalid external source identity digest');
    if (input.initialImport && (!/^[a-f0-9]{64}$/.test(input.initialImport.snapshotDigest)
      || !requiredText(input.initialImport.schemaVersion, 'schema version', 64)
      || (input.initialImport.eligibleCount !== null && !/^(0|[1-9]\d*)$/.test(input.initialImport.eligibleCount))
      || (input.initialImport.highWater !== null && (!input.initialImport.highWater || typeof input.initialImport.highWater !== 'object'
        || Array.isArray(input.initialImport.highWater)
        || Buffer.byteLength(stableJson(input.initialImport.highWater), 'utf8') > MAX_CURSOR_BYTES)))) throw new Error('Invalid external initial import metadata');
    const identityDigest = input.sourceIdentityDigest ?? digest(sourceIdentity!);
    return this.withImportOperation(input.signal, true, async (client) => {
      const account = await client.query<{ own_mid: string | null; selected_source_id: string | null; selected_source_generation: string | null;
        connection_mode: string; product_role: string | null; mode_revision: string }>(
        'SELECT own_mid, selected_source_id, selected_source_generation, connection_mode,product_role,mode_revision FROM line_accounts WHERE account_id=$1 FOR UPDATE', [input.accountId]);
      if (!account.rows[0] || account.rows[0].product_role !== 'PRIMARY_ADMIN') throw new Error('External monitoring requires a configured Primary Admin account');
      if (account.rows[0].own_mid !== input.ownMid) throw new Error('Verified LINE account identity mismatch');
      const adminBinding = await client.query<{ account_id: string; user_id: string; version: string }>(
        `SELECT agent.account_id,admin.user_id,v.version FROM line_accounts agent
         JOIN account_administrators admin ON admin.agent_role='AGENT' AND admin.role='PRIMARY_ADMIN'
         JOIN account_administrator_versions v ON v.agent_role='AGENT'
         WHERE agent.product_role='AGENT' AND admin.user_id=$1 FOR SHARE OF agent,admin,v`, [input.ownMid]);
      // No Agent account yet: the Primary Admin slot's verified official identity is the only authority, so the source
      // records no administrator binding. Any binding to another MID is still rejected.
      const noAgentBinding = !adminBinding.rows[0]
        && !(await client.query("SELECT 1 FROM account_administrators WHERE role='PRIMARY_ADMIN' FOR SHARE")).rowCount;
      if (!adminBinding.rows[0] && !noAgentBinding) throw new Error('External monitoring requires a verified Agent administrator binding');
      const boundAdmin = adminBinding.rows[0] ?? null;
      if (account.rows[0].selected_source_id) {
        const current = await client.query<{ source_id: string; generation: string; identity_digest: string; source_type: string; state: string;
          admin_binding_account_id: string | null; admin_binding_mid: string | null; admin_binding_version: string | null }>(
          'SELECT source_id,generation,identity_digest,source_type,state,admin_binding_account_id,admin_binding_mid,admin_binding_version FROM line_account_sources WHERE source_id=$1 FOR UPDATE',
          [account.rows[0].selected_source_id]);
        if (current.rows[0]?.source_type === 'EXTERNAL_MONITOR' && current.rows[0].identity_digest === identityDigest
          && current.rows[0].state === 'ACTIVE' && account.rows[0].connection_mode === 'EXTERNAL_MONITOR'
          && (boundAdmin === null
            ? current.rows[0].admin_binding_account_id === null
            : current.rows[0].admin_binding_account_id === boundAdmin.account_id
              && current.rows[0].admin_binding_mid === boundAdmin.user_id
              && Number(current.rows[0].admin_binding_version) === Number(boundAdmin.version))) {
          if (input.initialImport) {
            const checkpoint = await client.query('SELECT 1 FROM external_source_checkpoints WHERE source_id=$1 FOR UPDATE', [current.rows[0].source_id]);
            if (!checkpoint.rowCount) await client.query(`INSERT INTO external_source_checkpoints(source_id,account_id,generation,cursor,
              initial_import_complete,committed_count,high_water,eligible_count,snapshot_digest,import_schema_version,updated_at)
              VALUES ($1,$2,$3,'{}'::jsonb,false,0,$4::jsonb,$5,$6,$7,now())`,
            [current.rows[0].source_id, input.accountId, current.rows[0].generation,
              input.initialImport.highWater === null ? null : stableJson(input.initialImport.highWater), input.initialImport.eligibleCount,
              input.initialImport.snapshotDigest, input.initialImport.schemaVersion]);
          }
          return { sourceId: current.rows[0].source_id, generation: Number(current.rows[0].generation), modeRevision: Number(account.rows[0].mode_revision) };
        }
      }
      const next = await client.query<{ generation: string }>(
        "SELECT COALESCE(max(generation),0)+1 AS generation FROM line_account_sources WHERE account_id=$1 AND source_type='EXTERNAL_MONITOR'", [input.accountId]);
      const generation = Number(next.rows[0]!.generation);
      const sourceId = randomUUID();
      await client.query("UPDATE line_account_sources SET state='RETIRED', retired_at=now() WHERE account_id=$1 AND source_type='EXTERNAL_MONITOR' AND state NOT IN ('RETIRED','PURGING')", [input.accountId]);
      await client.query(`INSERT INTO line_account_sources(source_id,account_id,source_type,generation,identity_digest,verified_account_mid,
        state,read_capability,write_capability,admin_binding_account_id,admin_binding_mid,admin_binding_version)
        VALUES ($1,$2,'EXTERNAL_MONITOR',$3,$4,$5,'ACTIVE',true,false,$6,$7,$8)`,
      [sourceId, input.accountId, generation, identityDigest, input.ownMid, boundAdmin?.account_id ?? null,
        boundAdmin?.user_id ?? null, boundAdmin?.version ?? null]);
      if (input.initialImport) {
        await client.query(`INSERT INTO external_source_checkpoints(source_id,account_id,generation,cursor,initial_import_complete,
          committed_count,high_water,eligible_count,snapshot_digest,import_schema_version,updated_at)
          VALUES ($1,$2,$3,'{}'::jsonb,false,0,$4::jsonb,$5,$6,$7,now())`,
        [sourceId, input.accountId, generation, input.initialImport.highWater === null ? null : stableJson(input.initialImport.highWater),
          input.initialImport.eligibleCount, input.initialImport.snapshotDigest, input.initialImport.schemaVersion]);
      }
      await client.query(`UPDATE line_accounts SET connection_mode='EXTERNAL_MONITOR', selected_source_id=$2, selected_source_generation=$3,
        mode_revision=mode_revision+1, source_transition_state='STABLE', updated_at=now() WHERE account_id=$1`,
      [input.accountId, sourceId, generation]);
      return { sourceId, generation, modeRevision: Number(account.rows[0].mode_revision) + 1 };
    });
  }

  async getInitialImportState(input: { accountId: string; sourceId: string; generation: number; signal?: AbortSignal }): Promise<ExternalInitialImportState | null> {
    return this.withImportOperation(input.signal, false, async (client) => {
    const result = await client.query<{ initial_import_complete: boolean; committed_count: string; high_water: Record<string, unknown> | null;
      eligible_count: string | null; snapshot_digest: string | null; import_schema_version: string | null;
      identity_digest: string; cursor: Record<string, unknown> }>(`SELECT c.initial_import_complete,c.committed_count,c.high_water,c.eligible_count,c.snapshot_digest,c.import_schema_version,
        s.identity_digest,c.cursor
      FROM external_source_checkpoints c JOIN line_account_sources s USING(source_id,account_id,generation)
      JOIN line_accounts a ON a.account_id=s.account_id AND a.selected_source_id=s.source_id AND a.selected_source_generation=s.generation
      WHERE c.account_id=$1 AND c.source_id=$2 AND c.generation=$3 AND s.source_type='EXTERNAL_MONITOR'`,
    [input.accountId, input.sourceId, input.generation]);
    const row = result.rows[0];
    return row ? { accountId: input.accountId, sourceId: input.sourceId, generation: input.generation,
      initialImportComplete: row.initial_import_complete, committedCount: row.committed_count,
      highWater: row.high_water, eligibleCount: row.eligible_count,
      snapshotDigest: row.snapshot_digest, schemaVersion: row.import_schema_version, sourceIdentityDigest: row.identity_digest,
      cursor: row.cursor } : null;
    });
  }

  async resetUnfinishedInitialImport(input: { accountId: string; sourceId: string; generation: number; expectedModeRevision: number;
    expectedCheckpoint: Record<string, unknown>; sourceIdentityDigest: string; snapshotDigest: string; schemaVersion: string;
    highWater: Record<string, unknown> | null; eligibleCount: string | null; signal?: AbortSignal }): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(input.sourceIdentityDigest) || !/^[a-f0-9]{64}$/.test(input.snapshotDigest)
      || !requiredText(input.schemaVersion, 'schema version', 64)
      || (input.eligibleCount !== null && !/^(0|[1-9]\d*)$/.test(input.eligibleCount))) throw new Error('Invalid external import reset metadata');
    return this.withImportOperation(input.signal, true, async (client) => {
      const source = await client.query<{ mode_revision: string; identity_digest: string; state: string; source_type: string;
        connection_mode: string; transition_state: string; own_mid: string | null; verified_account_mid: string;
        admin_binding_mid: string | null; current_admin_mid: string | null; admin_binding_version: string | null;
        current_admin_version: string | null; product_role: string | null; agent_role: string | null; read_capability: boolean }>(
        `SELECT a.mode_revision,s.identity_digest,s.state,s.source_type,a.connection_mode,a.source_transition_state AS transition_state,
          a.own_mid,s.verified_account_mid,s.admin_binding_mid,admin.user_id AS current_admin_mid,
          s.admin_binding_version,av.version AS current_admin_version,a.product_role,agent.product_role AS agent_role,s.read_capability
         FROM line_accounts a JOIN line_account_sources s ON s.account_id=a.account_id AND s.source_id=a.selected_source_id
          AND s.generation=a.selected_source_generation JOIN line_accounts agent ON agent.account_id=s.admin_binding_account_id
         JOIN account_administrators admin ON admin.agent_role='AGENT' AND admin.role='PRIMARY_ADMIN'
         JOIN account_administrator_versions av ON av.agent_role='AGENT'
         WHERE a.account_id=$1 AND s.source_id=$2 AND s.generation=$3 FOR UPDATE OF a,s,agent,admin,av`,
        [input.accountId, input.sourceId, input.generation]);
      const row = source.rows[0] ?? await noAgentAuthority(client, input.accountId, input.sourceId, input.generation);
      if (!row || Number(row.mode_revision) !== input.expectedModeRevision || row.identity_digest !== input.sourceIdentityDigest
        || row.state !== 'ACTIVE' || row.source_type !== 'EXTERNAL_MONITOR' || row.connection_mode !== 'EXTERNAL_MONITOR'
        || row.transition_state !== 'STABLE' || row.own_mid !== row.verified_account_mid || row.own_mid !== row.admin_binding_mid
        || row.admin_binding_mid !== row.current_admin_mid || Number(row.admin_binding_version) !== Number(row.current_admin_version)
        || row.product_role !== 'PRIMARY_ADMIN' || row.agent_role !== 'AGENT' || !row.read_capability) {
        throw new Error('External initial import reset authority is stale');
      }
      const checkpoint = await client.query<{ cursor: Record<string, unknown>; initial_import_complete: boolean }>(
        'SELECT cursor,initial_import_complete FROM external_source_checkpoints WHERE source_id=$1 AND account_id=$2 AND generation=$3 FOR UPDATE',
        [input.sourceId, input.accountId, input.generation]);
      const current = checkpoint.rows[0];
      if (!current || current.initial_import_complete || stableJson(current.cursor) !== stableJson(input.expectedCheckpoint)) {
        throw new Error('Completed or changed imports cannot be reset');
      }
      await client.query('DELETE FROM external_source_observations WHERE source_id=$1 AND generation=$2', [input.sourceId, input.generation]);
      await client.query('DELETE FROM external_source_conflicts WHERE source_id=$1 AND generation=$2', [input.sourceId, input.generation]);
      await client.query('DELETE FROM external_source_batches WHERE source_id=$1 AND generation=$2', [input.sourceId, input.generation]);
      await client.query(`UPDATE external_source_checkpoints SET cursor='{}'::jsonb,committed_count=0,high_water=$4::jsonb,
        eligible_count=$5,snapshot_digest=$6,import_schema_version=$7,initial_import_complete=false,updated_at=now()
        WHERE source_id=$1 AND account_id=$2 AND generation=$3`, [input.sourceId, input.accountId, input.generation,
        input.highWater === null ? null : stableJson(input.highWater), input.eligibleCount, input.snapshotDigest, input.schemaVersion]);
    });
  }

  /**
   * Stage 1 of a cancel: one transaction fences the unfinished first import. The source becomes PURGING without read capability,
   * and the account stops selecting it with a new mode revision, so no writer and no startup resume can use it again.
   * A source that is already PURGING returns without a change.
   */
  async beginInitialImportPurge(input: { accountId: string; sourceId: string; generation: number; expectedModeRevision?: number;
    signal?: AbortSignal }): Promise<ExternalImportPurgeBegin> {
    requiredText(input.accountId, 'account ID', 512);
    input = { ...input, sourceId: assertPurgeSourceId(input.sourceId) };
    if (!Number.isSafeInteger(input.generation) || input.generation < 1) throw new Error('Invalid external source generation');
    if (input.expectedModeRevision !== undefined && (!Number.isSafeInteger(input.expectedModeRevision) || input.expectedModeRevision < 0)) {
      throw new Error('Invalid external mode revision');
    }
    return this.withImportOperation(input.signal, true, async (client) => {
      const source = await client.query<{ mode_revision: string; state: string; source_type: string;
        connection_mode: string; transition_state: string; own_mid: string | null; verified_account_mid: string;
        admin_binding_mid: string | null; current_admin_mid: string | null; admin_binding_version: string | null;
        current_admin_version: string | null; product_role: string | null; agent_role: string | null; read_capability: boolean }>(
        `SELECT a.mode_revision,s.state,s.source_type,a.connection_mode,a.source_transition_state AS transition_state,
          a.own_mid,s.verified_account_mid,s.admin_binding_mid,admin.user_id AS current_admin_mid,
          s.admin_binding_version,av.version AS current_admin_version,a.product_role,agent.product_role AS agent_role,s.read_capability
         FROM line_accounts a JOIN line_account_sources s ON s.account_id=a.account_id AND s.source_id=a.selected_source_id
          AND s.generation=a.selected_source_generation JOIN line_accounts agent ON agent.account_id=s.admin_binding_account_id
         JOIN account_administrators admin ON admin.agent_role='AGENT' AND admin.role='PRIMARY_ADMIN'
         JOIN account_administrator_versions av ON av.agent_role='AGENT'
         WHERE a.account_id=$1 AND s.source_id=$2 AND s.generation=$3 FOR UPDATE OF a,s,agent,admin,av`,
        [input.accountId, input.sourceId, input.generation]);
      const row = source.rows[0] ?? await noAgentAuthority(client, input.accountId, input.sourceId, input.generation);
      if (!row) {
        // A fenced source is no longer selected, so the authority query finds no row. Only a PURGING source of this account may pass.
        const purging = await client.query<{ state: string }>(
          'SELECT state FROM line_account_sources WHERE account_id=$1 AND source_id=$2 AND generation=$3 AND source_type=\'EXTERNAL_MONITOR\' FOR UPDATE',
          [input.accountId, input.sourceId, input.generation]);
        if (purging.rows[0]?.state === 'PURGING') {
          return { alreadyPurging: true, remainingMessages: await countPurgeableMessages(client, input.accountId, input.sourceId) };
        }
        throw new Error('External initial import purge authority is stale');
      }
      if ((input.expectedModeRevision !== undefined && Number(row.mode_revision) !== input.expectedModeRevision)
        || row.state !== 'ACTIVE' || row.source_type !== 'EXTERNAL_MONITOR' || row.connection_mode !== 'EXTERNAL_MONITOR'
        || row.transition_state !== 'STABLE' || row.own_mid !== row.verified_account_mid || row.own_mid !== row.admin_binding_mid
        || row.admin_binding_mid !== row.current_admin_mid || Number(row.admin_binding_version) !== Number(row.current_admin_version)
        || row.product_role !== 'PRIMARY_ADMIN' || row.agent_role !== 'AGENT' || !row.read_capability) {
        throw new Error('External initial import purge authority is stale');
      }
      const checkpoint = await client.query<{ initial_import_complete: boolean }>(
        'SELECT initial_import_complete FROM external_source_checkpoints WHERE source_id=$1 AND account_id=$2 AND generation=$3 FOR UPDATE',
        [input.sourceId, input.accountId, input.generation]);
      if (!checkpoint.rows[0] || checkpoint.rows[0].initial_import_complete) throw new Error('Completed imports cannot be cancelled');
      await client.query("UPDATE line_account_sources SET state='PURGING',read_capability=false WHERE source_id=$1 AND account_id=$2 AND generation=$3 AND state='ACTIVE'",
        [input.sourceId, input.accountId, input.generation]);
      await client.query(`UPDATE line_accounts SET selected_source_id=NULL,selected_source_generation=NULL,
        mode_revision=mode_revision+1,updated_at=now() WHERE account_id=$1`, [input.accountId]);
      return { alreadyPurging: false, remainingMessages: await countPurgeableMessages(client, input.accountId, input.sourceId) };
    });
  }

  /**
   * Stage 2 of a cancel: one bounded transaction. It runs the first stage that still has rows:
   * messages of the import, members, contacts, conversations, catalog records, observations, batches.
   * When no row is left and the file queue of the source is empty, it deletes the PURGING source row (cascade: checkpoint, receipts).
   * `files` is the pending slice of the file queue. The caller deletes those files, then calls deletePurgeFiles.
   */
  async purgeInitialImportBatch(input: { accountId: string; sourceId: string; limit?: number; signal?: AbortSignal }): Promise<ExternalImportPurgeBatch> {
    requiredText(input.accountId, 'account ID', 512);
    input = { ...input, sourceId: assertPurgeSourceId(input.sourceId) };
    const limit = input.limit ?? 500;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5000) throw new Error('Invalid external import purge batch limit');
    return this.withImportOperation(input.signal, true, async (client) => {
      const source = await client.query<{ generation: string; state: string }>(
        'SELECT generation,state FROM line_account_sources WHERE account_id=$1 AND source_id=$2 FOR UPDATE', [input.accountId, input.sourceId]);
      // A missing source row means that an earlier call finished the purge.
      if (!source.rows[0]) return { done: true, removedRows: 0, files: [] };
      if (source.rows[0].state !== 'PURGING') throw new Error('External import source is not being purged');
      const generation = Number(source.rows[0].generation);
      const removedRows = await purgeOneStage(client, input.accountId, input.sourceId, generation, limit);
      const files = await readPurgeFiles(client, input.sourceId, limit);
      if (removedRows > 0 || files.length > 0) return { done: false, removedRows, files };
      const finished = await client.query(`DELETE FROM line_account_sources WHERE account_id=$1 AND source_id=$2 AND state='PURGING'
        AND NOT EXISTS (SELECT 1 FROM external_import_purge_files WHERE source_id=$2)`, [input.accountId, input.sourceId]);
      return { done: (finished.rowCount ?? 0) === 1, removedRows: 0, files: [] };
    }, false);
  }

  /** Plain read of the first-import flag for the app snapshot. It does not take an import admission slot. Null when there is no checkpoint. */
  async readInitialImportComplete(input: { accountId: string; sourceId: string; generation: number }): Promise<boolean | null> {
    const result = await this.pool.query<{ initial_import_complete: boolean }>(
      'SELECT initial_import_complete FROM external_source_checkpoints WHERE account_id=$1 AND source_id=$2 AND generation=$3',
      [input.accountId, input.sourceId, input.generation]);
    return result.rows[0]?.initial_import_complete ?? null;
  }

  /** Sources whose purge did not finish (for example after a crash). The startup runner continues them before any resume. */
  async listPendingImportPurges(): Promise<Array<{ accountId: string; sourceId: string; generation: number }>> {
    const result = await this.pool.query<{ account_id: string; source_id: string; generation: string }>(
      "SELECT account_id,source_id,generation FROM line_account_sources WHERE state='PURGING' ORDER BY created_at,source_id");
    return result.rows.map((row) => ({ accountId: row.account_id, sourceId: row.source_id, generation: Number(row.generation) }));
  }

  /** The pending files of one purge, oldest first. */
  async listPurgeFiles(sourceId: string, limit = 500): Promise<ExternalImportPurgeFile[]> {
    sourceId = assertPurgeSourceId(sourceId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5000) throw new Error('Invalid external import purge file limit');
    return readPurgeFiles(this.pool, sourceId, limit);
  }

  /** Removes queue rows after the runner deleted their files (or found them gone). Returns the number of rows removed. */
  async deletePurgeFiles(sourceId: string, entries: readonly ExternalImportPurgeFile[]): Promise<number> {
    sourceId = assertPurgeSourceId(sourceId);
    if (entries.length === 0) return 0;
    if (entries.length > 5000) throw new Error('External import purge file list exceeds limit');
    const result = await this.pool.query(`DELETE FROM external_import_purge_files f WHERE f.source_id=$1
      AND (f.root_kind,f.root_ref,f.relative_path) IN (SELECT * FROM unnest($2::text[],$3::text[],$4::text[]))`,
    [sourceId, entries.map((entry) => entry.rootKind), entries.map((entry) => entry.rootRef), entries.map((entry) => entry.relativePath)]);
    return result.rowCount ?? 0;
  }

  async completeInitialImport(input: { accountId: string; sourceId: string; generation: number; expectedModeRevision: number;
    expectedCheckpoint: Record<string, unknown>; finalCursor: Record<string, unknown> | null; highWater: Record<string, unknown> | null;
    signal?: AbortSignal }): Promise<void> {
    return this.withImportOperation(input.signal, true, async (client) => {
      const authority = await client.query<{ mode_revision: string; state: string; connection_mode: string; transition_state: string;
        own_mid: string | null; verified_account_mid: string; admin_binding_mid: string | null; current_admin_mid: string | null;
        admin_binding_version: string | null; current_admin_version: string | null; product_role: string | null; agent_role: string | null;
        read_capability: boolean }>(`SELECT a.mode_revision,s.state,a.connection_mode,
        a.source_transition_state AS transition_state,a.own_mid,s.verified_account_mid,s.admin_binding_mid,
        admin.user_id AS current_admin_mid,s.admin_binding_version,av.version AS current_admin_version,a.product_role,
        agent.product_role AS agent_role,s.read_capability
        FROM line_accounts a JOIN line_account_sources s ON s.account_id=a.account_id AND s.source_id=a.selected_source_id
          AND s.generation=a.selected_source_generation JOIN line_accounts agent ON agent.account_id=s.admin_binding_account_id
        JOIN account_administrators admin ON admin.agent_role='AGENT' AND admin.role='PRIMARY_ADMIN'
        JOIN account_administrator_versions av ON av.agent_role='AGENT'
        WHERE a.account_id=$1 AND s.source_id=$2 AND s.generation=$3 AND s.source_type='EXTERNAL_MONITOR'
        FOR UPDATE OF a,s,agent,admin,av`, [input.accountId, input.sourceId, input.generation]);
      const row = authority.rows[0] ?? await noAgentAuthority(client, input.accountId, input.sourceId, input.generation);
      if (!row || row.state !== 'ACTIVE' || row.connection_mode !== 'EXTERNAL_MONITOR' || row.transition_state !== 'STABLE'
        || row.product_role !== 'PRIMARY_ADMIN' || row.agent_role !== 'AGENT' || !row.read_capability
        || Number(row.mode_revision) !== input.expectedModeRevision || row.own_mid !== row.verified_account_mid
        || row.own_mid !== row.admin_binding_mid || row.admin_binding_mid !== row.current_admin_mid
        || Number(row.admin_binding_version) !== Number(row.current_admin_version)) throw new Error('External initial import authority is stale');
      const checkpoint = await client.query<{ cursor: Record<string, unknown>; high_water: Record<string, unknown> | null;
        initial_import_complete: boolean; eligible_count: string | null; committed_count: string }>(`SELECT c.cursor,c.high_water,c.initial_import_complete,
        c.eligible_count,c.committed_count FROM external_source_checkpoints c
        WHERE c.source_id=$1 AND c.account_id=$2 AND c.generation=$3 FOR UPDATE`, [input.sourceId, input.accountId, input.generation]);
      const current = checkpoint.rows[0];
      if (!current || current.initial_import_complete || stableJson(current.cursor) !== stableJson(input.expectedCheckpoint)
        || stableJson(current.cursor) !== stableJson(input.finalCursor) || stableJson(current.high_water) !== stableJson(input.highWater)) {
        throw new Error('External initial import checkpoint is stale');
      }
      if (current.eligible_count !== null && BigInt(current.eligible_count) !== BigInt(current.committed_count)) {
        throw new Error('External initial import row count mismatch');
      }
      const pending = await client.query(`SELECT 1 FROM external_source_observations WHERE source_id=$1 AND generation=$2 AND status IN ('STAGED','CONFLICT') LIMIT 1`,
        [input.sourceId, input.generation]);
      if (pending.rowCount) throw new Error('External initial import has unprojected observations');
      await client.query(`UPDATE external_source_checkpoints SET initial_import_complete=true,updated_at=now()
        WHERE source_id=$1 AND account_id=$2 AND generation=$3 AND initial_import_complete=false`,
      [input.sourceId, input.accountId, input.generation]);
    }, false);
  }

  async stageAndProjectBatch(input: ExternalObservationBatch): Promise<ExternalBatchResult> {
    requiredText(input.accountId, 'account ID', 512);
    requiredText(input.sourceId, 'source ID', 64);
    requiredText(input.batchId, 'batch ID', 512);
    if (!Number.isSafeInteger(input.generation) || input.generation < 1) throw new Error('Invalid external source generation');
    if (!Number.isSafeInteger(input.expectedModeRevision) || input.expectedModeRevision < 0) throw new Error('Invalid external mode revision');
    if (!Array.isArray(input.observations) || input.observations.length > (input.initialImport === true ? MAX_INITIAL_IMPORT_OBSERVATIONS : MAX_OBSERVATIONS)) {
      throw new Error('External observation batch exceeds limit');
    }
    if (input.initialImport !== undefined && input.initialImport !== true) throw new Error('Invalid initial import page mode');
    if (!input.cursor || typeof input.cursor !== 'object' || Array.isArray(input.cursor)) throw new Error('Invalid external source cursor');
    const cursorJson = stableJson(input.cursor);
    if (Buffer.byteLength(cursorJson, 'utf8') > MAX_CURSOR_BYTES) throw new Error('External source cursor exceeds limit');
    if (input.expectedCheckpoint !== null && (!input.expectedCheckpoint || typeof input.expectedCheckpoint !== 'object'
      || Array.isArray(input.expectedCheckpoint))) throw new Error('Invalid external predecessor checkpoint');
    const expectedCheckpointJson = input.expectedCheckpoint === null ? null : stableJson(input.expectedCheckpoint);
    if (expectedCheckpointJson !== null && Buffer.byteLength(expectedCheckpointJson, 'utf8') > MAX_CURSOR_BYTES) {
      throw new Error('External predecessor checkpoint exceeds limit');
    }
    const observations = input.observations.map(normalizeObservation);
    if (input.initialImport && observations.some((observation) => observation.canonicalMessageId === null)) {
      throw new Error('External initial import page contains a row without a canonical message ID');
    }
    if (input.initialImport && new Set(observations.map((observation) => observation.observationId)).size !== observations.length) {
      throw new Error('External initial import page contains a duplicate observation');
    }
    if (input.tail && (!input.tail.marker || typeof input.tail.marker !== 'object'
      || Array.isArray(input.tail.marker))) throw new Error('Invalid external tail checkpoint');
    if (input.tail && input.expectedCheckpoint === null) throw new Error('External tail repair requires an existing checkpoint');
    if (input.tail && Buffer.byteLength(stableJson(input.tail), 'utf8') > MAX_CURSOR_BYTES) {
      throw new Error('External tail checkpoint exceeds limit');
    }
    if (input.tail && Buffer.byteLength(stableJson({ ...(input.expectedCheckpoint ?? {}), tail: input.tail.marker }), 'utf8') > MAX_CURSOR_BYTES) {
      throw new Error('External checkpoint exceeds limit');
    }
    const payloadJson = stableJson({ expectedModeRevision: input.expectedModeRevision, expectedCheckpoint: input.expectedCheckpoint,
      initialImport: input.initialImport === true,
      cursor: input.cursor, tail: input.tail ?? null, observations });
    const batchLimit = input.initialImport === true ? MAX_INITIAL_IMPORT_BATCH_BYTES : MAX_BATCH_BYTES;
    if (Buffer.byteLength(payloadJson, 'utf8') > batchLimit) throw new Error('External observation batch exceeds limit');
    const payloadDigest = digest(payloadJson);
    return this.withImportOperation(input.signal, true, async (client) => {
      const binding = await client.query<{ own_mid: string | null; verified_account_mid: string; identity_digest: string; state: string;
        product_role: string | null; source_transition_state: string; connection_mode: string; mode_revision: string;
        admin_binding_account_id: string | null; admin_binding_mid: string | null; admin_binding_version: string | null;
        agent_role: string | null; current_admin_mid: string | null; current_admin_version: string | null }>(
        `SELECT a.own_mid,s.verified_account_mid,s.identity_digest,s.state,a.product_role,a.source_transition_state,
          a.connection_mode,a.mode_revision,s.admin_binding_account_id,s.admin_binding_mid,s.admin_binding_version,
          agent.product_role AS agent_role,admin.user_id AS current_admin_mid,av.version AS current_admin_version
         FROM line_accounts a JOIN line_account_sources s
          ON s.account_id=a.account_id AND s.source_id=a.selected_source_id AND s.generation=a.selected_source_generation
         JOIN line_accounts agent ON agent.account_id=s.admin_binding_account_id
         JOIN account_administrators admin ON admin.agent_role='AGENT' AND admin.role='PRIMARY_ADMIN'
         JOIN account_administrator_versions av ON av.agent_role='AGENT'
         WHERE a.account_id=$1 AND a.connection_mode='EXTERNAL_MONITOR' AND s.source_id=$2 AND s.generation=$3
          AND s.source_type='EXTERNAL_MONITOR' AND s.read_capability=true FOR UPDATE OF a,s,agent,admin,av`,
        [input.accountId, input.sourceId, input.generation]);
      const boundRow = binding.rows[0] ?? await noAgentAuthority(client, input.accountId, input.sourceId, input.generation);
      if (!boundRow || boundRow.state !== 'ACTIVE' || boundRow.own_mid !== boundRow.verified_account_mid) {
        throw new Error('External source generation is stale');
      }
      const authority = boundRow;
      if (authority.product_role !== 'PRIMARY_ADMIN' || authority.source_transition_state !== 'STABLE'
        || authority.connection_mode !== 'EXTERNAL_MONITOR' || Number(authority.mode_revision) !== input.expectedModeRevision) {
        throw new Error('External source authority is stale');
      }
      if (!authority.admin_binding_account_id || !authority.admin_binding_mid || !authority.admin_binding_version
        || authority.agent_role !== 'AGENT' || authority.current_admin_mid !== authority.admin_binding_mid
        || Number(authority.current_admin_version) !== Number(authority.admin_binding_version)
        || authority.admin_binding_mid !== authority.own_mid) {
        throw new Error('External administrator binding is stale');
      }
      const priorBatch = await client.query<{ payload_digest: string; result: ExternalBatchResult }>(
        'SELECT payload_digest,result FROM external_source_batches WHERE source_id=$1 AND generation=$2 AND batch_id=$3 FOR UPDATE',
        [input.sourceId, input.generation, input.batchId]);
      if (priorBatch.rows[0]) {
        if (priorBatch.rows[0].payload_digest !== payloadDigest) throw new Error('External batch replay digest mismatch');
        return { ...priorBatch.rows[0].result, changedMessages: priorBatch.rows[0].result.changedMessages ?? [], replayed: true };
      }
      const checkpoint = await client.query<{ account_id: string; generation: string; cursor: Record<string, unknown> }>(
        'SELECT account_id,generation,cursor FROM external_source_checkpoints WHERE source_id=$1 FOR UPDATE', [input.sourceId]);
      const checkpointRow = checkpoint.rows[0];
      if (input.expectedCheckpoint === null ? checkpointRow !== undefined
        : !checkpointRow || checkpointRow.account_id !== input.accountId || Number(checkpointRow.generation) !== input.generation
          || stableJson(checkpointRow.cursor) !== expectedCheckpointJson) {
        throw new Error('External predecessor checkpoint mismatch');
      }
      if (input.initialImport) {
        const status = await client.query<{ initial_import_complete: boolean }>(
          'SELECT initial_import_complete FROM external_source_checkpoints WHERE source_id=$1', [input.sourceId]);
        if (!status.rows[0] || status.rows[0].initial_import_complete) throw new Error('External initial import is no longer active');
      }
      let committedCursor = input.cursor;
      if (input.tail) committedCursor = { ...(input.expectedCheckpoint ?? {}), tail: input.tail.marker };
      await client.query(`INSERT INTO external_source_batches(source_id,account_id,generation,batch_id,payload_digest,result)
        VALUES ($1,$2,$3,$4,$5,'{}'::jsonb)`, [input.sourceId, input.accountId, input.generation, input.batchId, payloadDigest]);

      let projected = 0;
      let newlyProjected = 0;
      let conflicts = 0;
      const changedMessages: ExternalChangedMessage[] = [];
      if (input.initialImport && !input.tail && observations.length > 0 && supportsInitialPageBulkWrite(observations)) {
        const bulk = await projectInitialPageBulk(client, input, observations);
        projected = bulk.projected;
        newlyProjected = bulk.newlyProjected;
        changedMessages.push(...bulk.changedMessages);
      } else {
        const nameCandidates: ExternalObservation[] = [];
        for (const observation of observations) {
        const normalizedJson = stableJson(observation);
        const normalizedDigest = canonicalDigest(observation);
        const staged = await client.query(`INSERT INTO external_source_observations(source_id,account_id,generation,observation_id,batch_id,
          canonical_message_id,normalized_digest,normalized_payload,status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'STAGED')
          ON CONFLICT (source_id,generation,observation_id) DO NOTHING RETURNING observation_id`,
        [input.sourceId, input.accountId, input.generation, observation.observationId, input.batchId, observation.canonicalMessageId,
          normalizedDigest, normalizedJson]);
        if (!staged.rowCount) {
          const existing = await client.query<{ normalized_digest: string; status: string; normalized_payload: ExternalObservation;
            canonical_message_id: string | null;
            raw_native_payload: unknown }>(
            `SELECT o.normalized_digest,o.status,o.normalized_payload,o.canonical_message_id,m.raw->'native' AS raw_native_payload
             FROM external_source_observations o LEFT JOIN messages m
              ON m.account_id=o.account_id AND m.message_id=o.canonical_message_id
             WHERE o.source_id=$1 AND o.generation=$2 AND o.observation_id=$3 FOR UPDATE OF o`,
            [input.sourceId, input.generation, observation.observationId]);
          const prior = existing.rows[0];
          const effectiveObservation = mergeStoredNativeFields(observation, prior?.normalized_payload, prior?.raw_native_payload);
          const effectiveJson = stableJson(effectiveObservation);
          const effectiveDigest = canonicalDigest(effectiveObservation);
          const nativeIdentityMatches = prior?.status === 'PROJECTED'
            && prior.canonical_message_id === effectiveObservation.canonicalMessageId
            && Boolean(prior.normalized_payload?.nativePayload || effectiveObservation.nativePayload);
          if (prior?.normalized_digest !== effectiveDigest && nativeIdentityMatches) {
            await client.query(`UPDATE external_source_observations SET batch_id=$4,canonical_message_id=$5,
              normalized_digest=$6,normalized_payload=$7::jsonb,conflict_reason=NULL
              WHERE source_id=$1 AND generation=$2 AND observation_id=$3`,
            [input.sourceId, input.generation, observation.observationId, input.batchId, effectiveObservation.canonicalMessageId,
              effectiveDigest, effectiveJson]);
            nameCandidates.push(effectiveObservation);
            if (await upsertCanonicalLineMessage(client, input.accountId, input.sourceId, effectiveObservation)) {
              changedMessages.push({ chatType: effectiveObservation.chatType, chatId: effectiveObservation.chatId,
                messageId: effectiveObservation.canonicalMessageId! });
            }
            projected++;
          } else if (prior?.normalized_digest !== effectiveDigest) {
            await client.query(`INSERT INTO external_source_conflicts(source_id,account_id,generation,observation_id,batch_id,
              canonical_message_id,normalized_digest,normalized_payload,conflict_reason)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'SOURCE_ID_REUSED_WITH_CHANGED_DIGEST') ON CONFLICT DO NOTHING`,
            [input.sourceId, input.accountId, input.generation, observation.observationId, input.batchId,
              effectiveObservation.canonicalMessageId, effectiveDigest, effectiveJson]);
            conflicts++;
          } else if (prior?.status === 'CONFLICT') conflicts++;
          else if (input.initialImport && prior?.status !== 'PROJECTED') throw new Error('External initial import found a staged observation');
          else if (prior?.status === 'PROJECTED') {
            if (nativeFieldsDiffer(prior.normalized_payload, effectiveObservation)) {
              await client.query(`UPDATE external_source_observations SET batch_id=$4,normalized_payload=$5::jsonb
                WHERE source_id=$1 AND generation=$2 AND observation_id=$3`,
              [input.sourceId, input.generation, observation.observationId, input.batchId, effectiveJson]);
            }
            if (input.tail && prior.normalized_digest === effectiveDigest) {
              const repair = await this.repairProjectedObservation(client, input, effectiveObservation);
              if (repair.status === 'CONFLICT') {
                await client.query(`INSERT INTO external_source_conflicts(source_id,account_id,generation,observation_id,batch_id,
                  canonical_message_id,normalized_digest,normalized_payload,conflict_reason)
                  VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'CANONICAL_ARCHIVE_MISMATCH') ON CONFLICT DO NOTHING`,
                [input.sourceId, input.accountId, input.generation, effectiveObservation.observationId, input.batchId,
                  effectiveObservation.canonicalMessageId, effectiveDigest, effectiveJson]);
                conflicts++;
              }
              else {
                nameCandidates.push(effectiveObservation);
                if (repair.changed) changedMessages.push({ chatType: effectiveObservation.chatType, chatId: effectiveObservation.chatId,
                  messageId: effectiveObservation.canonicalMessageId! });
                projected++;
              }
            } else {
              nameCandidates.push(effectiveObservation);
              if (effectiveObservation.nativePayload || effectiveObservation.nativeStickerMetadata) {
                if (await upsertCanonicalLineMessage(client, input.accountId, input.sourceId, effectiveObservation)) {
                  changedMessages.push({ chatType: effectiveObservation.chatType, chatId: effectiveObservation.chatId,
                    messageId: effectiveObservation.canonicalMessageId! });
                }
              }
              projected++;
            }
          }
          continue;
        }
        if (!observation.canonicalMessageId) continue;
        nameCandidates.push(observation);
        const changed = await projectStagedSourceObservation(client, { accountId: input.accountId, sourceId: input.sourceId,
          generation: input.generation, observation, origin: 'EXTERNAL_MONITOR' });
        if (changed && observation.canonicalMessageId) changedMessages.push({ chatType: observation.chatType, chatId: observation.chatId, messageId: observation.canonicalMessageId });
        projected++;
        newlyProjected++;
      }
        const updatedNames = await upsertCommunityMemberNames(client, input.accountId, nameCandidates, input.sourceId);
        addNameChangedMessages(changedMessages, nameCandidates, updatedNames);
        addUniqueChangedMessages(changedMessages, await updateExternalMentionRanges(client, input.accountId, nameCandidates));
      }
      if (input.initialImport && conflicts > 0) throw new Error('External initial import page contains a conflict');
      const result: ExternalBatchResult = { staged: observations.length, projected, conflicts, replayed: false, changedMessages };
      await client.query(`INSERT INTO external_source_checkpoints(source_id,account_id,generation,cursor,committed_count,updated_at)
        VALUES ($1,$2,$3,$4::jsonb,$5,now()) ON CONFLICT(source_id) DO UPDATE SET generation=EXCLUDED.generation,
          cursor=EXCLUDED.cursor,committed_count=external_source_checkpoints.committed_count+$5,updated_at=now()`,
      [input.sourceId, input.accountId, input.generation, stableJson(committedCursor), input.initialImport ? newlyProjected : 0]);
      await client.query('UPDATE external_source_batches SET result=$4::jsonb WHERE source_id=$1 AND generation=$2 AND batch_id=$3',
        [input.sourceId, input.generation, input.batchId, JSON.stringify(result)]);
      return result;
    });
  }

  /** Commits one bounded native catalog page without moving message progress. */
  async storeNativeCatalogPage(input: { accountId: string; sourceId: string; generation: number; expectedModeRevision: number;
    expectedCheckpoint: Record<string, unknown> | null; snapshotDigest: string; batchId: string;
    records: readonly NativeCatalogRecord[]; signal?: AbortSignal }): Promise<NativeCatalogPageResult> {
    requiredText(input.accountId, 'account ID', 512);
    requiredText(input.sourceId, 'source ID', 64);
    if (!Number.isSafeInteger(input.generation) || input.generation < 1) throw new Error('Invalid external source generation');
    if (!Number.isSafeInteger(input.expectedModeRevision) || input.expectedModeRevision < 0) throw new Error('Invalid external mode revision');
    if (!/^[a-f0-9]{64}$/.test(input.snapshotDigest)) throw new Error('Invalid external snapshot digest');
    if (!input.batchId.startsWith('catalog:')) throw new Error('Native catalog batch ID must use the catalog prefix');
    requiredText(input.batchId, 'catalog batch ID', 512);
    if (!Array.isArray(input.records) || input.records.length > MAX_NATIVE_CATALOG_RECORDS) throw new Error('Native catalog page exceeds record limit');
    if (input.expectedCheckpoint !== null && (!isPlainRecord(input.expectedCheckpoint)
      || Buffer.byteLength(stableJson(input.expectedCheckpoint), 'utf8') > MAX_CURSOR_BYTES)) {
      throw new Error('Invalid external predecessor checkpoint');
    }
    const parsedRecords = input.records.map((record) => NativeCatalogRecordSchema.parse(record));
    const uniqueRecords = new Map<string, NativeCatalogRecord>();
    for (const record of parsedRecords) {
      const key = stableJson([record.tableName, record.recordKey]);
      const prior = uniqueRecords.get(key);
      if (prior && prior.nativePayload.sourceDigest !== record.nativePayload.sourceDigest) {
        throw new Error('Native catalog page contains a duplicate key with different source data');
      }
      if (!prior) uniqueRecords.set(key, record);
    }
    const records = [...uniqueRecords.values()];
    const payloadJson = stableJson({ expectedModeRevision: input.expectedModeRevision, expectedCheckpoint: input.expectedCheckpoint,
      snapshotDigest: input.snapshotDigest, records: parsedRecords });
    if (Buffer.byteLength(payloadJson, 'utf8') > MAX_NATIVE_CATALOG_PAGE_BYTES) throw new Error('Native catalog page exceeds byte limit');
    const payloadDigest = digest(payloadJson);
    return this.withImportOperation(input.signal, true, async (client) => {
      const authority = await client.query<{ mode_revision: string; identity_digest: string; state: string; source_type: string;
        connection_mode: string; transition_state: string; own_mid: string | null; verified_account_mid: string;
        admin_binding_mid: string | null; current_admin_mid: string | null; admin_binding_version: string | null;
        current_admin_version: string | null; product_role: string | null; agent_role: string | null; read_capability: boolean }>(
        `SELECT a.mode_revision,s.identity_digest,s.state,s.source_type,a.connection_mode,a.source_transition_state AS transition_state,
          a.own_mid,s.verified_account_mid,s.admin_binding_mid,admin.user_id AS current_admin_mid,
          s.admin_binding_version,av.version AS current_admin_version,a.product_role,agent.product_role AS agent_role,s.read_capability
         FROM line_accounts a JOIN line_account_sources s ON s.account_id=a.account_id AND s.source_id=a.selected_source_id
          AND s.generation=a.selected_source_generation JOIN line_accounts agent ON agent.account_id=s.admin_binding_account_id
         JOIN account_administrators admin ON admin.agent_role='AGENT' AND admin.role='PRIMARY_ADMIN'
         JOIN account_administrator_versions av ON av.agent_role='AGENT'
         WHERE a.account_id=$1 AND s.source_id=$2 AND s.generation=$3 AND s.source_type='EXTERNAL_MONITOR'
         FOR UPDATE OF a,s,agent,admin,av`, [input.accountId, input.sourceId, input.generation]);
      const row = authority.rows[0] ?? await noAgentAuthority(client, input.accountId, input.sourceId, input.generation);
      if (!row || Number(row.mode_revision) !== input.expectedModeRevision || row.state !== 'ACTIVE'
        || row.source_type !== 'EXTERNAL_MONITOR' || row.connection_mode !== 'EXTERNAL_MONITOR' || row.transition_state !== 'STABLE'
        || row.own_mid !== row.verified_account_mid || row.own_mid !== row.admin_binding_mid || row.admin_binding_mid !== row.current_admin_mid
        || Number(row.admin_binding_version) !== Number(row.current_admin_version) || row.product_role !== 'PRIMARY_ADMIN'
        || row.agent_role !== 'AGENT' || !row.read_capability) throw new Error('External source authority is stale');
      const prior = await client.query<{ payload_digest: string; result: NativeCatalogPageResult }>(
        'SELECT payload_digest,result FROM external_source_batches WHERE source_id=$1 AND generation=$2 AND batch_id=$3 FOR UPDATE',
        [input.sourceId, input.generation, input.batchId]);
      if (prior.rows[0]) {
        if (prior.rows[0].payload_digest !== payloadDigest) throw new Error('External batch replay digest mismatch');
        return { ...prior.rows[0].result, replayed: true };
      }
      const checkpoint = await client.query<{ account_id: string; generation: string; cursor: Record<string, unknown>;
        snapshot_digest: string | null }>(
        'SELECT account_id,generation,cursor,snapshot_digest FROM external_source_checkpoints WHERE source_id=$1 FOR UPDATE', [input.sourceId]);
      const current = checkpoint.rows[0];
      if (!current || current.account_id !== input.accountId || Number(current.generation) !== input.generation
        || stableJson(current.cursor) !== stableJson(input.expectedCheckpoint) || current.snapshot_digest !== input.snapshotDigest) {
        throw new Error('External predecessor checkpoint mismatch');
      }
      await client.query(`INSERT INTO external_source_batches(source_id,account_id,generation,batch_id,payload_digest,result)
        VALUES ($1,$2,$3,$4,$5,'{}'::jsonb)`, [input.sourceId, input.accountId, input.generation, input.batchId, payloadDigest]);
      const upserted = records.length === 0 ? { rowCount: 0 } : await client.query(`INSERT INTO native_source_catalog_records(
          account_id,source_id,generation,table_name,record_key,source_digest,native_payload)
        SELECT $1,$2,$3,row.table_name,row.record_key,row.source_digest,row.native_payload
          FROM jsonb_to_recordset($4::jsonb) AS row(table_name text,record_key text,source_digest text,native_payload jsonb)
        ON CONFLICT(source_id,generation,table_name,record_key) DO UPDATE SET
          source_digest=EXCLUDED.source_digest,native_payload=EXCLUDED.native_payload,updated_at=now()
        WHERE native_source_catalog_records.source_digest IS DISTINCT FROM EXCLUDED.source_digest
        RETURNING record_key`, [input.accountId, input.sourceId, input.generation, JSON.stringify(records.map((record) => ({
        table_name: record.tableName, record_key: record.recordKey,
        source_digest: record.nativePayload.sourceDigest, native_payload: record.nativePayload,
      })))]);
      const result: NativeCatalogPageResult = { stored: records.length, changed: upserted.rowCount ?? 0, replayed: false };
      await client.query('UPDATE external_source_batches SET result=$4::jsonb WHERE source_id=$1 AND generation=$2 AND batch_id=$3',
        [input.sourceId, input.generation, input.batchId, JSON.stringify(result)]);
      return result;
    });
  }

  /**
   * Commits one bounded native directory page (friend names and computed conversation titles) in a
   * single transaction. Idempotent upserts keyed by account; it never moves message progress. A
   * computed title overwrites a stale one, but an empty computed title never blanks an existing title.
   */
  async storeNativeDirectoryPage(input: { accountId: string; sourceId: string; generation: number; expectedModeRevision: number;
    rows: readonly NativeDirectoryRow[]; signal?: AbortSignal }): Promise<NativeDirectoryPageResult> {
    requiredText(input.accountId, 'account ID', 512);
    requiredText(input.sourceId, 'source ID', 64);
    if (!Number.isSafeInteger(input.generation) || input.generation < 1) throw new Error('Invalid external source generation');
    if (!Number.isSafeInteger(input.expectedModeRevision) || input.expectedModeRevision < 0) throw new Error('Invalid external mode revision');
    if (!Array.isArray(input.rows) || input.rows.length > MAX_NATIVE_DIRECTORY_ROWS) throw new Error('Native directory page exceeds row limit');
    const rows = input.rows.map((row) => NativeDirectoryRowSchema.parse(row));
    const contacts = rows.flatMap((row) => row.kind === 'contact'
      ? [{ mid: row.mid, displayName: row.displayName, nickname: row.nickname,
        ...(row.picturePath === undefined ? {} : { picturePath: row.picturePath }), nativeType: row.type, nativeStatus: row.status }] : []);
    const contactPictures = new Map(contacts.map((contact) => [contact.mid, normalizeNativePicturePath(contact.picturePath)]));
    const conversations = new Map<string, { chat_type: string; chat_id: string; title: string | null; picture_path: string | null; native_metadata: NativeConversationMetadata }>();
    for (const row of rows) {
      if (row.kind !== 'conversation') continue;
      conversations.set(stableJson([row.chatType, row.chatId]), { chat_type: row.chatType, chat_id: row.chatId,
        title: row.title, picture_path: row.chatType === 'direct' ? contactPictures.get(row.chatId) ?? null : normalizeNativePicturePath(row.picturePath),
        native_metadata: NativeConversationMetadataSchema.parse(row.nativeMetadata) });
    }
    const conversationRows = [...conversations.values()];
    return this.withImportOperation(input.signal, true, async (client) => {
      await assertExternalSourceAuthority(client, input);
      const contactsChanged = await upsertLineContacts(client, input.accountId, contacts, input.sourceId);
      const directPeerIds = [...new Set(conversationRows.filter((row) => row.chat_type === 'direct').map((row) => row.chat_id))];
      const persistedPictures = new Map<string, string | null>();
      if (directPeerIds.length > 0) {
        const persisted = await client.query<{ mid: string; picture_path: string | null }>(
          'SELECT mid,picture_path FROM line_contacts WHERE account_id=$1 AND mid=ANY($2::text[])', [input.accountId, directPeerIds]);
        for (const contact of persisted.rows) persistedPictures.set(contact.mid, contact.picture_path);
      }
      for (const row of conversationRows) {
        if (row.chat_type !== 'direct') continue;
        row.picture_path = contactPictures.get(row.chat_id) ?? persistedPictures.get(row.chat_id) ?? null;
      }
      let conversationsChanged = 0;
      if (conversationRows.length > 0) {
        const payload = JSON.stringify(conversationRows);
        const inserted = await client.query(`INSERT INTO conversations(account_id,chat_type,chat_id,title,native_metadata,picture_path,created_by_source_id)
          SELECT $1,row.chat_type,row.chat_id,COALESCE(row.title,''),row.native_metadata,row.picture_path,$3::uuid
            FROM jsonb_to_recordset($2::jsonb) AS row(chat_type text,chat_id text,title text,picture_path text,native_metadata jsonb)
          ON CONFLICT(account_id,chat_type,chat_id) DO NOTHING`, [input.accountId, payload, input.sourceId]);
        const updated = await client.query(`UPDATE conversations AS conversation SET
            title=COALESCE(supplied.title,conversation.title),native_metadata=supplied.native_metadata,
            picture_path=COALESCE(supplied.picture_path,conversation.picture_path),updated_at=now()
          FROM jsonb_to_recordset($2::jsonb) AS supplied(chat_type text,chat_id text,title text,picture_path text,native_metadata jsonb)
          WHERE conversation.account_id=$1 AND conversation.chat_type=supplied.chat_type AND conversation.chat_id=supplied.chat_id
            AND ((supplied.title IS NOT NULL AND conversation.title IS DISTINCT FROM supplied.title)
              OR conversation.native_metadata IS DISTINCT FROM supplied.native_metadata
              OR conversation.picture_path IS DISTINCT FROM COALESCE(supplied.picture_path,conversation.picture_path))`, [input.accountId, payload]);
        conversationsChanged = (inserted.rowCount ?? 0) + (updated.rowCount ?? 0);
      }
      return { contacts: contacts.length, contactsChanged, conversationsChanged };
    });
  }

  /** Commits one live forward page and its bounded tail reconciliation atomically. */
  async commitDirectPoll(input: ExternalDirectPollInput): Promise<ExternalDirectPollResult> {
    requiredText(input.accountId, 'account ID', 512);
    requiredText(input.sourceId, 'source ID', 64);
    requiredText(input.batchId, 'batch ID', 512);
    if (!Number.isSafeInteger(input.generation) || input.generation < 1) throw new Error('Invalid external source generation');
    if (!Number.isSafeInteger(input.expectedModeRevision) || input.expectedModeRevision < 0) throw new Error('Invalid external mode revision');
    if (!input.cursor || typeof input.cursor !== 'object' || Array.isArray(input.cursor)
      || Buffer.byteLength(stableJson(input.cursor), 'utf8') > MAX_CURSOR_BYTES) throw new Error('Invalid external source cursor');
    if (input.expectedCheckpoint !== null && (!input.expectedCheckpoint || typeof input.expectedCheckpoint !== 'object'
      || Array.isArray(input.expectedCheckpoint) || Buffer.byteLength(stableJson(input.expectedCheckpoint), 'utf8') > MAX_CURSOR_BYTES)) {
      throw new Error('Invalid external predecessor checkpoint');
    }
    if (!Array.isArray(input.forwardObservations) || input.forwardObservations.length > MAX_OBSERVATIONS) {
      throw new Error('External forward page exceeds limit');
    }
    if (!Array.isArray(input.tailObservations) || input.tailObservations.length > MAX_TAIL_OBSERVATIONS) throw new Error('External live tail exceeds limit');
    const tailWindow = input.tailWindow === undefined ? undefined : normalizeTailWindow(input.tailWindow);
    const presenceWindows = input.presenceWindows === undefined ? undefined : normalizePresenceWindows(input.presenceWindows);
    if (presenceWindows !== undefined && tailWindow === undefined) throw new Error('External presence windows require a tail window');
    const forward = input.forwardObservations.map(normalizeObservation);
    const forwardingText=new Map(input.forwardObservations.map((observation)=>[observation.observationId,
      redactSensitiveText(observation.text??'').text]));
    const tail = input.tailObservations.map(normalizeObservation);
    if (forward.some((row) => row.canonicalMessageId === null) || tail.some((row) => row.canonicalMessageId === null)) {
      throw new Error('External direct poll contains a row without a canonical message ID');
    }
    if (new Set(forward.map((row) => row.observationId)).size !== forward.length
      || new Set(tail.map((row) => row.observationId)).size !== tail.length) throw new Error('External direct poll contains duplicate observations');
    const unreadEntries = normalizeUnreadCounts(input.unreadCounts);
    const expectedCheckpointJson = input.expectedCheckpoint === null ? null : stableJson(input.expectedCheckpoint);
    const payloadJson = stableJson({ expectedModeRevision: input.expectedModeRevision, expectedCheckpoint: input.expectedCheckpoint,
      cursor: input.cursor, forwardObservations: forward, tailObservations: tail,
      ...(input.dispatchEligible === true ? { dispatchEligible: true } : {}),
      ...(tailWindow === undefined ? {} : { tailWindow }),
      ...(presenceWindows === undefined ? {} : { presenceWindows }),
      ...(unreadEntries === undefined ? {} : { unreadCounts: unreadEntries }) });
    if (Buffer.byteLength(payloadJson, 'utf8') > MAX_BATCH_BYTES) throw new Error('External observation batch exceeds limit');
    const payloadDigest = digest(payloadJson);

    return this.withImportOperation(input.signal, true, async (client) => {
      const control = input.dispatchEligible === true
        ? await client.query<{ control_epoch: string; active_account_id: string | null }>(
          `SELECT c.control_epoch,a.account_id AS active_account_id FROM account_control c
           LEFT JOIN line_accounts a ON a.mode='ACTIVE_CONTROL' WHERE c.singleton=true FOR SHARE OF c`)
        : { rows: [] as Array<{ control_epoch: string; active_account_id: string | null }> };
      const binding = await client.query<{ own_mid: string | null; verified_account_mid: string; state: string;
        product_role: string | null; source_transition_state: string; connection_mode: string; mode_revision: string;
        admin_binding_account_id: string | null; admin_binding_mid: string | null; admin_binding_version: string | null;
        agent_role: string | null; agent_own_mid: string | null; current_admin_mid: string | null; current_admin_version: string | null }>(
        `SELECT a.own_mid,s.verified_account_mid,s.state,a.product_role,a.source_transition_state,a.connection_mode,a.mode_revision,
          s.admin_binding_account_id,s.admin_binding_mid,s.admin_binding_version,agent.product_role AS agent_role,agent.own_mid AS agent_own_mid,
          admin.user_id AS current_admin_mid,av.version AS current_admin_version
         FROM line_accounts a JOIN line_account_sources s
          ON s.account_id=a.account_id AND s.source_id=a.selected_source_id AND s.generation=a.selected_source_generation
         JOIN line_accounts agent ON agent.account_id=s.admin_binding_account_id
         JOIN account_administrators admin ON admin.agent_role='AGENT' AND admin.role='PRIMARY_ADMIN'
         JOIN account_administrator_versions av ON av.agent_role='AGENT'
         WHERE a.account_id=$1 AND a.connection_mode='EXTERNAL_MONITOR' AND s.source_id=$2 AND s.generation=$3
          AND s.source_type='EXTERNAL_MONITOR' AND s.read_capability=true FOR UPDATE OF a,s,agent,admin,av`,
        [input.accountId, input.sourceId, input.generation]);
      const authority = binding.rows[0] ?? await noAgentAuthority(client, input.accountId, input.sourceId, input.generation);
      if (!authority || authority.state !== 'ACTIVE' || authority.own_mid !== authority.verified_account_mid) throw new Error('External source generation is stale');
      if (authority.product_role !== 'PRIMARY_ADMIN' || authority.source_transition_state !== 'STABLE'
        || authority.connection_mode !== 'EXTERNAL_MONITOR' || Number(authority.mode_revision) !== input.expectedModeRevision) {
        throw new Error('External source authority is stale');
      }
      if (!authority.admin_binding_account_id || !authority.admin_binding_mid || !authority.admin_binding_version
        || authority.agent_role !== 'AGENT' || authority.current_admin_mid !== authority.admin_binding_mid
        || Number(authority.current_admin_version) !== Number(authority.admin_binding_version)
        || authority.admin_binding_mid !== authority.own_mid) throw new Error('External administrator binding is stale');

      const priorBatch = await client.query<{ payload_digest: string; result: ExternalDirectPollResult }>(
        'SELECT payload_digest,result FROM external_source_batches WHERE source_id=$1 AND generation=$2 AND batch_id=$3 FOR UPDATE',
        [input.sourceId, input.generation, input.batchId]);
      if (priorBatch.rows[0]) {
        if (priorBatch.rows[0].payload_digest !== payloadDigest) throw new Error('External batch replay digest mismatch');
        return { ...priorBatch.rows[0].result, changedMessages: [], unreadChanged: 0, dispatchReceipts: [], replayed: true };
      }

      const checkpoint = await client.query<{ account_id: string; generation: string; cursor: Record<string, unknown> }>(
        'SELECT account_id,generation,cursor FROM external_source_checkpoints WHERE source_id=$1 FOR UPDATE', [input.sourceId]);
      const checkpointRow = checkpoint.rows[0];
      if (input.expectedCheckpoint === null ? checkpointRow !== undefined
        : !checkpointRow || checkpointRow.account_id !== input.accountId || Number(checkpointRow.generation) !== input.generation
          || stableJson(checkpointRow.cursor) !== expectedCheckpointJson) throw new Error('External predecessor checkpoint mismatch');

      const changed = new Map<string, ExternalChangedMessage>();
      const dispatchReceipts: ExternalMonitorAgentReceipt[] = [];
      let projected = 0;
      let conflicts = 0;
      let tailRepaired = 0;
      let receiptWritten = false;
      const ensureBatchReceipt = async () => {
        if (receiptWritten) return;
        await client.query(`INSERT INTO external_source_batches(source_id,account_id,generation,batch_id,payload_digest,result)
          VALUES ($1,$2,$3,$4,$5,'{}'::jsonb)`, [input.sourceId, input.accountId, input.generation, input.batchId, payloadDigest]);
        receiptWritten = true;
      };
      const rememberChanged = (row: ExternalObservation) => {
        if (row.canonicalMessageId) changed.set(stableJson([row.chatType, row.chatId, row.canonicalMessageId]),
          { chatType: row.chatType, chatId: row.chatId, messageId: row.canonicalMessageId });
      };

      const nameCandidates: ExternalObservation[] = [];
      if (forward.length) {
        await ensureBatchReceipt();
        for (const incomingObservation of forward) {
          if (isLocalSendingRow(incomingObservation)) continue;
          let observation = incomingObservation;
          let normalizedJson = stableJson(observation);
          let normalizedDigest = canonicalDigest(observation);
          const staged = await client.query(`INSERT INTO external_source_observations(source_id,account_id,generation,observation_id,batch_id,
            canonical_message_id,normalized_digest,normalized_payload,status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'STAGED')
            ON CONFLICT (source_id,generation,observation_id) DO NOTHING RETURNING observation_id`,
          [input.sourceId, input.accountId, input.generation, observation.observationId, input.batchId, observation.canonicalMessageId,
            normalizedDigest, normalizedJson]);
          const directMapping = hasNativeLineMessageIdentity(observation) && observation.chatType === 'direct' && authority.agent_own_mid
            && observation.chatId === authority.agent_own_mid && observation.senderId === authority.own_mid;
          const groupMapping = observation.chatType === 'group' || observation.chatType === 'room'
            ? await client.query(`SELECT 1 FROM conversations c JOIN conversation_members cm
                ON cm.account_id=c.account_id AND cm.chat_type=c.chat_type AND cm.chat_id=c.chat_id
               WHERE c.account_id=$1 AND c.chat_type=$2 AND c.chat_id=$3 AND cm.member_id=$4`,
              [authority.admin_binding_account_id, observation.chatType, observation.chatId, authority.agent_own_mid])
            : null;
          if (staged.rowCount === 1 && input.dispatchEligible === true && observation.senderId.length > 0
            && ['text','image','video','audio','file','sticker','contact','event','location','rich'].includes(observation.kind)
            && hasNativeLineMessageIdentity(observation) && authority.agent_own_mid
            && control.rows[0]?.active_account_id === authority.admin_binding_account_id
            && (directMapping || (groupMapping?.rowCount === 1 && observation.senderId !== authority.agent_own_mid))) {
            const receipt: ExternalMonitorAgentReceipt = { sourceId: input.sourceId, generation: input.generation,
              observationId: observation.observationId, monitoredAccountId: input.accountId,
              agentAccountId: authority.admin_binding_account_id!, modeRevision: input.expectedModeRevision,
              adminBindingMid: authority.admin_binding_mid!, adminBindingVersion: Number(authority.admin_binding_version),
              controlEpoch: Number(control.rows[0]!.control_epoch), chatType: observation.chatType as ExternalMonitorAgentReceipt['chatType'], sourceChatId: observation.chatId,
              targetChatId: observation.chatType === 'direct' ? authority.own_mid : observation.chatId,
              senderId: observation.senderId, messageId: observation.canonicalMessageId!, observation };
            await client.query(`INSERT INTO external_monitor_agent_receipts(source_id,generation,observation_id,monitored_account_id,
              agent_account_id,mode_revision,admin_binding_mid,admin_binding_version,control_epoch,chat_type,source_chat_id,
              target_chat_id,sender_id,message_id,observation)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb)
              ON CONFLICT(source_id,generation,observation_id) DO NOTHING`,
            [receipt.sourceId, receipt.generation, receipt.observationId, receipt.monitoredAccountId, receipt.agentAccountId,
              receipt.modeRevision, receipt.adminBindingMid, receipt.adminBindingVersion, receipt.controlEpoch, receipt.chatType,
              receipt.sourceChatId, receipt.targetChatId, receipt.senderId, receipt.messageId, stableJson(receipt.observation)]);
            dispatchReceipts.push(receipt);
          }
          if (!staged.rowCount) {
            const existing = await client.query<{ batch_id: string; normalized_digest: string; status: string;
              normalized_payload: ExternalObservation; canonical_message_id: string | null; raw_native_payload: unknown }>(
              `SELECT o.batch_id,o.normalized_digest,o.status,o.normalized_payload,o.canonical_message_id,m.raw->'native' AS raw_native_payload
               FROM external_source_observations o LEFT JOIN messages m
                ON m.account_id=o.account_id AND m.message_id=o.canonical_message_id
               WHERE o.source_id=$1 AND o.generation=$2 AND o.observation_id=$3 FOR UPDATE OF o`,
              [input.sourceId, input.generation, observation.observationId]);
            const row = existing.rows[0];
            observation = mergeStoredNativeFields(incomingObservation, row?.normalized_payload, row?.raw_native_payload);
            normalizedJson = stableJson(observation);
            normalizedDigest = canonicalDigest(observation);
            if (row?.normalized_digest !== normalizedDigest && row?.status === 'PROJECTED'
              && row.canonical_message_id === observation.canonicalMessageId) {
              await client.query(`UPDATE external_source_observations SET batch_id=$4,canonical_message_id=$5,
                normalized_digest=$6,normalized_payload=$7::jsonb,conflict_reason=NULL
                WHERE source_id=$1 AND generation=$2 AND observation_id=$3`,
              [input.sourceId, input.generation, observation.observationId, input.batchId, observation.canonicalMessageId, normalizedDigest, normalizedJson]);
              nameCandidates.push(observation);
              if (await upsertCanonicalLineMessage(client, input.accountId, input.sourceId, observation)) rememberChanged(observation);
              await client.query(`INSERT INTO message_source_provenance(account_id,message_id,source_id,generation,observation_id,origin,redacted)
                VALUES ($1,$2,$3,$4,$5,'EXTERNAL_MONITOR',true) ON CONFLICT DO NOTHING`,
              [input.accountId, observation.canonicalMessageId, input.sourceId, input.generation, observation.observationId]);
              projected++;
              continue;
            }
            if (row?.normalized_digest !== normalizedDigest) {
              await client.query(`INSERT INTO external_source_conflicts(source_id,account_id,generation,observation_id,batch_id,
                canonical_message_id,normalized_digest,normalized_payload,conflict_reason)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'SOURCE_ID_REUSED_WITH_CHANGED_DIGEST') ON CONFLICT DO NOTHING`,
              [input.sourceId, input.accountId, input.generation, observation.observationId, input.batchId,
                observation.canonicalMessageId, normalizedDigest, normalizedJson]);
              conflicts++;
              continue;
            }
            if (row?.status === 'CONFLICT') { conflicts++; continue; }
            if (row?.status === 'PROJECTED' && nativeFieldsDiffer(row.normalized_payload, observation)) {
              await client.query(`UPDATE external_source_observations SET batch_id=$4,normalized_payload=$5::jsonb
                WHERE source_id=$1 AND generation=$2 AND observation_id=$3`,
              [input.sourceId, input.generation, observation.observationId, input.batchId, normalizedJson]);
            }
          }
          nameCandidates.push(observation);
          if (await upsertCanonicalLineMessage(client, input.accountId, input.sourceId, observation)) rememberChanged(observation);
          if (staged.rowCount === 1 && input.dispatchEligible === true) {
            await captureScheduleForward(client,{ accountId:input.accountId,chatType:observation.chatType,chatId:observation.chatId,messageId:observation.canonicalMessageId!,attachmentOrder:observation.attachments?.map((item)=>item.id)??[],externalMonitor:true },forwardingText.get(observation.observationId));
            // Message watch of the Agent tasks: under a SAVEPOINT, so a capture failure never aborts this ingress transaction.
            await captureTaskTriggersSafely(client,{ accountId:input.accountId,chatType:observation.chatType,chatId:observation.chatId,messageId:observation.canonicalMessageId! },{ forceRules:true });
            // Group todo list: a mention of the Primary Admin or a reply to the Primary Admin. Under a SAVEPOINT, like the task watch.
            await captureTodoSafely(client,{ accountId:input.accountId,chatType:observation.chatType,chatId:observation.chatId,messageId:observation.canonicalMessageId! });
          }
          await client.query(`INSERT INTO message_source_provenance(account_id,message_id,source_id,generation,observation_id,origin,redacted)
            VALUES ($1,$2,$3,$4,$5,'EXTERNAL_MONITOR',true) ON CONFLICT DO NOTHING`,
          [input.accountId, observation.canonicalMessageId, input.sourceId, input.generation, observation.observationId]);
          await client.query(`UPDATE external_source_observations SET status='PROJECTED'
            WHERE source_id=$1 AND generation=$2 AND observation_id=$3`, [input.sourceId, input.generation, observation.observationId]);
          projected++;
        }
        await client.query(`INSERT INTO external_source_checkpoints(source_id,account_id,generation,cursor,committed_count,updated_at)
          VALUES ($1,$2,$3,$4::jsonb,0,now()) ON CONFLICT(source_id) DO UPDATE SET generation=EXCLUDED.generation,
            cursor=EXCLUDED.cursor,updated_at=now()`,
        [input.sourceId, input.accountId, input.generation, stableJson(input.cursor)]);
      }

      for (const incomingObservation of tail) {
        if (isLocalSendingRow(incomingObservation)) continue;
        const existing = await client.query<{ batch_id: string; canonical_message_id: string | null;
          normalized_digest: string; status: string; normalized_payload: ExternalObservation; raw_native_payload: unknown }>(
          `SELECT o.batch_id,o.canonical_message_id,o.normalized_digest,o.status,o.normalized_payload,m.raw->'native' AS raw_native_payload
           FROM external_source_observations o LEFT JOIN messages m
            ON m.account_id=o.account_id AND m.message_id=o.canonical_message_id
           WHERE o.source_id=$1 AND o.generation=$2 AND o.observation_id=$3 FOR UPDATE OF o`,
          [input.sourceId, input.generation, incomingObservation.observationId]);
        const row = existing.rows[0];
        const observation = mergeStoredNativeFields(incomingObservation, row?.normalized_payload, row?.raw_native_payload);
        if (row && row.canonical_message_id !== observation.canonicalMessageId) {
          throw new Error('External live tail observation identity mismatch');
        }
        if (row?.status === 'CONFLICT') throw new Error('External live tail observation is in conflict');
        const provenance = await client.query<{ message_id: string }>(
          'SELECT message_id FROM message_source_provenance WHERE source_id=$1 AND generation=$2 AND observation_id=$3 FOR UPDATE',
          [input.sourceId, input.generation, observation.observationId]);
        if (provenance.rows[0] && provenance.rows[0].message_id !== observation.canonicalMessageId) throw new Error('External live tail provenance identity mismatch');
        const normalizedDigest = canonicalDigest(observation);
        const canonicalMatches = await canonicalLineMessageMatches(client, input.accountId, observation);
        const needsProjection = !row || row.status !== 'PROJECTED' || row.normalized_digest !== normalizedDigest
          || !canonicalMatches || !provenance.rows[0] || nativeFieldsDiffer(row.normalized_payload, observation);
        if (needsProjection) await ensureBatchReceipt();
        if (!row) {
          await client.query(`INSERT INTO external_source_observations(source_id,account_id,generation,observation_id,batch_id,
            canonical_message_id,normalized_digest,normalized_payload,status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'STAGED')`,
          [input.sourceId, input.accountId, input.generation, observation.observationId, input.batchId,
            observation.canonicalMessageId, normalizedDigest, stableJson(observation)]);
        } else if (needsProjection) {
          await client.query(`UPDATE external_source_observations SET batch_id=$4,canonical_message_id=$5,
            normalized_digest=$6,normalized_payload=$7::jsonb,status='STAGED',conflict_reason=NULL
            WHERE source_id=$1 AND generation=$2 AND observation_id=$3`,
          [input.sourceId, input.generation, observation.observationId, input.batchId,
            observation.canonicalMessageId, normalizedDigest, stableJson(observation)]);
        }
        nameCandidates.push(observation);
        const wasChanged = await upsertCanonicalLineMessage(client, input.accountId, input.sourceId, observation);
        if (!provenance.rows[0]) await client.query(`INSERT INTO message_source_provenance(account_id,message_id,source_id,generation,observation_id,origin,redacted)
          VALUES ($1,$2,$3,$4,$5,'EXTERNAL_MONITOR',true) ON CONFLICT DO NOTHING`,
        [input.accountId, observation.canonicalMessageId, input.sourceId, input.generation, observation.observationId]);
        if (needsProjection) await client.query(`UPDATE external_source_observations
          SET status='PROJECTED' WHERE source_id=$1 AND generation=$2 AND observation_id=$3`,
        [input.sourceId, input.generation, observation.observationId]);
        if (needsProjection) tailRepaired++;
        if (wasChanged) rememberChanged(observation);
      }

      if (tailWindow !== undefined) {
        const marks = await reconcileSourceDeletions(client, input, tailWindow, tail, forward);
        if (marks.length > 0) await ensureBatchReceipt();
        for (const row of marks) changed.set(stableJson([row.chatType, row.chatId, row.messageId]), row);
      }
      let presenceGuardedMissing = 0;
      for (const window of presenceWindows ?? []) {
        const presence = await reconcilePresenceWindow(client, input, window, tail, forward);
        presenceGuardedMissing += presence.guardedMissing;
        if (presence.marks.length > 0) await ensureBatchReceipt();
        for (const row of presence.marks) changed.set(stableJson([row.chatType, row.chatId, row.messageId]), row);
      }

      const updatedNames = await upsertCommunityMemberNames(client, input.accountId, nameCandidates, input.sourceId);
      const updatedMentions = await updateExternalMentionRanges(client, input.accountId, nameCandidates);
      if (updatedNames.size > 0 && !receiptWritten) await ensureBatchReceipt();
      if (updatedMentions.length > 0 && !receiptWritten) await ensureBatchReceipt();
      for (const observation of nameCandidates) {
        const memberKey = communityMemberKey(observation);
        if (!observation.canonicalMessageId || memberKey === null || !updatedNames.has(memberKey)) continue;
        changed.set(stableJson([observation.chatType, observation.chatId, observation.canonicalMessageId]), {
          chatType: observation.chatType, chatId: observation.chatId, messageId: observation.canonicalMessageId });
      }
      for (const row of updatedMentions) changed.set(stableJson([row.chatType, row.chatId, row.messageId]), row);

      // LINE's _chat._unreadCount is the only authority: listed chats take that count, every other conversation of this
      // account becomes 0. Only rows whose value changes are written (updated_at is left alone to keep list order).
      let unreadChanged = 0;
      if (unreadEntries !== undefined) {
        const wanted = JSON.stringify(unreadEntries.map(([chatId, count]) => ({ chat_id: chatId, count })));
        const updated = await client.query(
          `WITH wanted AS (SELECT chat_id,count FROM jsonb_to_recordset($2::jsonb) AS w(chat_id text,count integer))
           UPDATE conversations c SET unread_count=COALESCE((SELECT w.count FROM wanted w WHERE w.chat_id=c.chat_id),0)
           WHERE c.account_id=$1 AND c.chat_id <> '__local_agent_room__'
             AND c.unread_count IS DISTINCT FROM COALESCE((SELECT w.count FROM wanted w WHERE w.chat_id=c.chat_id),0)`,
          [input.accountId, wanted]);
        unreadChanged = updated.rowCount ?? 0;
        if (unreadChanged > 0) await ensureBatchReceipt();
      }

      const result: ExternalDirectPollResult = { staged: forward.length, projected, conflicts, replayed: false,
        changedMessages: [...changed.values()], tailRepaired, unreadChanged, dispatchReceipts,
        ...(presenceGuardedMissing > 0 ? { presenceGuardedMissing } : {}) };
      if (receiptWritten) await client.query('UPDATE external_source_batches SET result=$4::jsonb WHERE source_id=$1 AND generation=$2 AND batch_id=$3',
        [input.sourceId, input.generation, input.batchId, JSON.stringify(result)]);
      return result;
    });
  }

  private async repairProjectedObservation(client: PoolClient, input: ExternalObservationBatch,
    observation: ExternalObservation): Promise<{ status: 'OK' | 'CONFLICT'; changed: boolean }> {
    if (!observation.canonicalMessageId) return { status: 'OK', changed: false };
    const provenance = await client.query<{ message_id: string }>(
      'SELECT message_id FROM message_source_provenance WHERE source_id=$1 AND generation=$2 AND observation_id=$3 FOR UPDATE',
      [input.sourceId, input.generation, observation.observationId]);
    if (provenance.rows[0] && provenance.rows[0].message_id !== observation.canonicalMessageId) return { status: 'CONFLICT', changed: false };
    const changed = await upsertCanonicalLineMessage(client, input.accountId, input.sourceId, observation);
    if (!provenance.rows[0]) await client.query(`INSERT INTO message_source_provenance(account_id,message_id,source_id,generation,observation_id,origin,redacted)
      VALUES ($1,$2,$3,$4,$5,'EXTERNAL_MONITOR',true)`,
    [input.accountId, observation.canonicalMessageId, input.sourceId, input.generation, observation.observationId]);
    return { status: 'OK', changed };
  }
}

const MAX_TAIL_IDS = 50;
const MAX_TAIL_OBSERVATIONS = 100;
const MAX_PRESENCE_MISSING = 20;
const MAX_PRESENCE_WINDOWS = 4;
const MAX_PRESENCE_IDS = 500;
function normalizePresenceWindows(value: ExternalPresenceWindow[]): ExternalPresenceWindow[] {
  if (!Array.isArray(value) || value.length > MAX_PRESENCE_WINDOWS) throw new Error('Invalid external presence windows');
  return value.map((window) => {
    if (!isPlainRecord(window) || typeof window.chatId !== 'string' || !window.chatId || window.chatId.length > 512
      || typeof window.lowerTime !== 'string' || !/^\d{1,16}$/.test(window.lowerTime)
      || !Array.isArray(window.ids) || window.ids.length > MAX_PRESENCE_IDS
      || window.ids.some((id) => typeof id !== 'string' || !id || id.length > 512) || new Set(window.ids).size !== window.ids.length) {
      throw new Error('Invalid external presence window');
    }
    return { chatId: window.chatId, upper: normalizeTailCursor(window.upper), lowerTime: window.lowerTime, ids: [...window.ids] };
  });
}

/**
 * Marks messages of one chat whose original row is missing from a presence window (deleted at the source). Same rule as
 * reconcileSourceDeletions, limited to that chat and to the window's time range (lowerTime exclusive). Marks nothing when more than
 * MAX_PRESENCE_MISSING rows are missing. A window without ids is valid: every stored row in its range is missing.
 */
async function reconcilePresenceWindow(client: PoolClient, input: ExternalDirectPollInput, window: ExternalPresenceWindow,
  tail: readonly ExternalObservation[], forward: readonly ExternalObservation[]): Promise<{ marks: ExternalChangedMessage[]; guardedMissing: number }> {
  const present = [...window.ids.map((id) => `official-line-db:${id}`), ...tail.map((row) => row.observationId),
    ...forward.map((row) => row.observationId)];
  const changed: ExternalChangedMessage[] = [];
  // Rows of this window that are visible again lose their mark (same rule as reconcileSourceDeletions for tail rows).
  if (window.ids.length > 0) {
    const cleared = await client.query<{ chat_type: ChatType; chat_id: string; message_id: string }>(
      `UPDATE messages SET raw=raw - 'sourceDeleted' WHERE account_id=$1 AND raw ? 'sourceDeleted' AND message_id IN (
         SELECT p.message_id FROM message_source_provenance p
         WHERE p.account_id=$1 AND p.source_id=$2 AND p.generation=$3 AND p.observation_id = ANY($4::text[]))
       RETURNING chat_type,chat_id,message_id`,
      [input.accountId, input.sourceId, input.generation, window.ids.map((id) => `official-line-db:${id}`)]);
    for (const row of cleared.rows) changed.push({ chatType: row.chat_type, chatId: row.chat_id, messageId: row.message_id });
  }
  const epochMs = "round(extract(epoch from date_trunc('milliseconds', m.occurred_at))::numeric * 1000)::bigint";
  // The plain chat_id and occurred_at bounds let messages_chronology_idx (account_id, chat_type, chat_id, occurred_at) narrow the scan;
  // the monitor writes the native chat id as chat_id. The epoch-millisecond checks keep the exact boundaries.
  const missing = await client.query<{ chat_type: ChatType; chat_id: string; message_id: string }>(
    `SELECT m.chat_type,m.chat_id,m.message_id FROM messages m
     WHERE m.account_id=$1 AND m.chat_type = ANY($8::text[]) AND m.chat_id=$7
      AND m.occurred_at >= to_timestamp(($6::bigint + 1) / 1000.0) AND m.occurred_at < to_timestamp(($5::bigint + 1) / 1000.0)
      AND NOT (m.raw ? 'sourceDeleted') AND m.message_id IN (
       SELECT p.message_id FROM message_source_provenance p
       JOIN external_source_observations o ON o.source_id=p.source_id AND o.generation=p.generation AND o.observation_id=p.observation_id
        AND o.normalized_payload->>'nativeConversationId'=$7
       WHERE p.account_id=$1 AND p.source_id=$2 AND p.generation=$3 AND p.observation_id LIKE 'official-line-db:%'
        AND NOT (p.observation_id = ANY($4::text[])))
      AND ${epochMs} <= $5::bigint AND ${epochMs} > $6::bigint
     ORDER BY m.occurred_at DESC,m.message_id DESC LIMIT ${MAX_PRESENCE_IDS} FOR UPDATE OF m`,
    [input.accountId, input.sourceId, input.generation, present, window.upper.createdTime, window.lowerTime, window.chatId,
      ['direct', 'group', 'room', 'community', 'thread']]);
  if (missing.rows.length === 0) return { marks: changed, guardedMissing: 0 };
  if (missing.rows.length > MAX_PRESENCE_MISSING) return { marks: changed, guardedMissing: missing.rows.length };
  await client.query(`UPDATE messages SET raw=COALESCE(raw,'{}'::jsonb) || jsonb_build_object('sourceDeleted',
    jsonb_build_object('detectedAt',$3::text)) WHERE account_id=$1 AND message_id=ANY($2::text[])`,
  [input.accountId, missing.rows.map((row) => row.message_id), new Date().toISOString()]);
  for (const row of missing.rows) changed.push({ chatType: row.chat_type, chatId: row.chat_id, messageId: row.message_id });
  return { marks: changed, guardedMissing: 0 };
}

function normalizeTailCursor(value: unknown): ExternalTailCursor {
  if (!isPlainRecord(value) || typeof value.createdTime !== 'string' || !/^\d{1,16}$/.test(value.createdTime)
    || typeof value.id !== 'string' || !value.id || value.id.length > 512) throw new Error('Invalid external tail window cursor');
  return { createdTime: value.createdTime, id: value.id };
}
function normalizeTailWindow(value: ExternalTailWindow): ExternalTailWindow {
  if (!isPlainRecord(value) || !Array.isArray(value.ids) || value.ids.length > MAX_TAIL_IDS
    || value.ids.some((id) => typeof id !== 'string' || !id || id.length > 512) || new Set(value.ids).size !== value.ids.length) {
    throw new Error('Invalid external tail window ids');
  }
  return { upper: normalizeTailCursor(value.upper), lower: value.lower === null ? null : normalizeTailCursor(value.lower),
    ids: [...value.ids] };
}

/**
 * Marks messages of this source whose original row is missing from a complete round tail (deleted at the source) and clears
 * the mark of tail rows that are visible again. Touches only `messages.raw.sourceDeleted`; the exact lower-boundary
 * millisecond is never judged.
 */
async function reconcileSourceDeletions(client: PoolClient, input: ExternalDirectPollInput, window: ExternalTailWindow,
  tail: readonly ExternalObservation[], forward: readonly ExternalObservation[]): Promise<ExternalChangedMessage[]> {
  const present = [...window.ids.map((id) => `official-line-db:${id}`), ...tail.map((row) => row.observationId)];
  for (const row of forward) present.push(row.observationId);
  const epochMs = "round(extract(epoch from date_trunc('milliseconds', m.occurred_at))::numeric * 1000)::bigint";
  const missing = await client.query<{ chat_type: ChatType; chat_id: string; message_id: string }>(
    `SELECT m.chat_type,m.chat_id,m.message_id FROM messages m
     WHERE m.account_id=$1 AND NOT (m.raw ? 'sourceDeleted') AND m.message_id IN (
       SELECT p.message_id FROM message_source_provenance p
       WHERE p.account_id=$1 AND p.source_id=$2 AND p.generation=$3 AND p.observation_id LIKE 'official-line-db:%'
        AND NOT (p.observation_id = ANY($4::text[])))
      AND ${epochMs} <= $5::bigint AND ($6::bigint IS NULL OR ${epochMs} > $6::bigint)
     ORDER BY m.occurred_at DESC,m.message_id DESC LIMIT 50 FOR UPDATE OF m`,
    [input.accountId, input.sourceId, input.generation, present, window.upper.createdTime, window.lower?.createdTime ?? null]);
  const changed: ExternalChangedMessage[] = [];
  if (missing.rows.length > 0) {
    await client.query(`UPDATE messages SET raw=COALESCE(raw,'{}'::jsonb) || jsonb_build_object('sourceDeleted',
      jsonb_build_object('detectedAt',$3::text)) WHERE account_id=$1 AND message_id=ANY($2::text[])`,
    [input.accountId, missing.rows.map((row) => row.message_id), new Date().toISOString()]);
    for (const row of missing.rows) changed.push({ chatType: row.chat_type, chatId: row.chat_id, messageId: row.message_id });
  }
  const ids = tail.map((row) => row.canonicalMessageId).filter((id): id is string => id !== null);
  if (ids.length > 0) {
    const cleared = await client.query<{ chat_type: ChatType; chat_id: string; message_id: string }>(
      `UPDATE messages SET raw=raw - 'sourceDeleted' WHERE account_id=$1 AND message_id=ANY($2::text[]) AND raw ? 'sourceDeleted'
       RETURNING chat_type,chat_id,message_id`, [input.accountId, ids]);
    for (const row of cleared.rows) changed.push({ chatType: row.chat_type, chatId: row.chat_id, messageId: row.message_id });
  }
  return changed;
}

async function canonicalLineMessageMatches(client: PoolClient, accountId: string,
  observation: ExternalObservation): Promise<boolean> {
  if (!observation.canonicalMessageId) return false;
  const existing = await client.query<{ chat_type: string; chat_id: string; sender_id: string; kind: string;
    text_content: string | null; content: MessageContent | null; content_rule_version: number; reply_to_message_id: string | null;
    occurred_at: Date | string; raw: Record<string, unknown> | null }>(
    'SELECT chat_type,chat_id,sender_id,kind,text_content,content,content_rule_version,reply_to_message_id,occurred_at,raw FROM messages WHERE account_id=$1 AND message_id=$2 FOR UPDATE',
    [accountId, observation.canonicalMessageId]);
  const prior = existing.rows[0];
  const projection = bridgeProjection(observation, prior, await chatEventNames(client, accountId, observation));
  return Boolean(prior && prior.chat_type === observation.chatType && prior.chat_id === observation.chatId
    && prior.sender_id === observation.senderId && prior.kind === projection.kind
    && (projection.content?.type === 'unsent' || prior.text_content === observation.text)
    && projectionMatches(prior, projection)
    && new Date(prior.occurred_at).getTime() === new Date(observation.occurredAt).getTime()
    && stableJson(prior.raw ?? {}) === stableJson(buildExternalMessageRaw(prior.raw ?? {}, observation)));
}

/** Names for a type-18 chat event's MIDs; undefined (no query) for every other row. */
async function chatEventNames(client: PoolClient, accountId: string, observation: ExternalObservation): Promise<ReadonlyMap<string, string> | undefined> {
  const mids = nativeChatEventMids(observation.nativePayload);
  return mids.length === 0 ? undefined : loadChatEventNames(client, accountId, observation.chatType, observation.chatId, mids);
}

type StoredProjection = { content: MessageContent | null; content_rule_version: number; reply_to_message_id: string | null };
type BridgeProjection = { kind: string; content: MessageContent | null; version: number; replyToMessageId: string | null };

/**
 * Layer 2 at write time: converts the observation's plaintext Layer-1 row with the content bridge, inside the caller's
 * insert transaction. A `dpapi` envelope (or none) cannot be read, so the stored projection stays unchanged.
 */
function bridgeProjection(observation: ExternalObservation, prior: StoredProjection | null | undefined,
  names?: ReadonlyMap<string, string>): BridgeProjection {
  const bridged = bridgeNativeEnvelope(observation.nativePayload, undefined, names);
  if (bridged) return { kind: bridged.kind, content: bridged.content, version: bridged.version, replyToMessageId: bridged.replyToMessageId };
  if (observation.livePayload) {
    const live = bridgeLiveMessage({ raw: observation.livePayload.raw, contact: observation.livePayload.contact });
    if (live) return { kind: live.kind, content: live.content, version: live.version, replyToMessageId: live.replyToMessageId };
  }
  return { kind: observation.kind, content: prior?.content ?? null, version: prior?.content_rule_version ?? 0,
    replyToMessageId: prior?.reply_to_message_id ?? null };
}
function projectionMatches(prior: StoredProjection, projection: BridgeProjection): boolean {
  return stableJson(prior.content ?? null) === stableJson(projection.content) && prior.content_rule_version === projection.version
    && (prior.reply_to_message_id ?? null) === projection.replyToMessageId;
}

function buildExternalMessageRaw(existing: Record<string, unknown>, observation: ExternalObservation): Record<string, unknown> {
  if (observation.livePayload) {
    const liveRaw = isPlainRecord(observation.livePayload.raw) ? observation.livePayload.raw : { workerRaw: observation.livePayload.raw };
    return { ...existing, ...liveRaw, ...(observation.livePayload.contact ? { loginContact: observation.livePayload.contact } : {}) };
  }
  const previousMessage = isPlainRecord(existing.message) ? existing.message : {};
  const previousMetadata = isPlainRecord(previousMessage.contentMetadata) ? previousMessage.contentMetadata : {};
  const retainedStickerMetadata = NativeStickerMetadataSchema.safeParse({
    ...(typeof previousMetadata.STKID === 'string' ? { STKID: previousMetadata.STKID } : {}),
    ...(typeof previousMetadata.STKPKGID === 'string' ? { STKPKGID: previousMetadata.STKPKGID } : {}),
    ...(typeof previousMetadata.STKVER === 'string' ? { STKVER: previousMetadata.STKVER } : {}),
    ...(typeof previousMetadata.STKTXT === 'string' ? { STKTXT: previousMetadata.STKTXT } : {}),
    ...(previousMetadata.STKOPT === 'A' ? { STKOPT: previousMetadata.STKOPT } : {}),
  });
  if (observation.nativePayload === undefined && observation.nativeStickerMetadata === undefined
    && existing.native === undefined && !retainedStickerMetadata.success) return existing;
  const contentMetadata: Record<string, unknown> = retainedStickerMetadata.success ? retainedStickerMetadata.data : {};
  if (observation.nativeStickerMetadata !== undefined) {
    if (typeof contentMetadata.STKID === 'string' && observation.nativeStickerMetadata.STKID !== contentMetadata.STKID) {
      delete contentMetadata.STKPKGID;
      delete contentMetadata.STKVER;
      delete contentMetadata.STKTXT;
      delete contentMetadata.STKOPT;
    }
    Object.assign(contentMetadata, observation.nativeStickerMetadata);
  }
  const message: Record<string, unknown> = {
    id: observation.canonicalMessageId,
    from: observation.senderId,
    contentType: observation.nativeContentType,
    createdTime: new Date(observation.occurredAt).getTime(),
    text: observation.text,
  };
  if (Object.keys(contentMetadata).length > 0) message.contentMetadata = contentMetadata;
  else delete message.contentMetadata;
  const native = observation.nativePayload
    ? (isPlainRecord(existing.native) && existing.native.sourceDigest === observation.nativePayload.sourceDigest
        && !(existing.native.encoding === 'dpapi' && observation.nativePayload.encoding === 'plain')
      ? existing.native : observation.nativePayload)
    : existing.native;
  // Keep the pre-recall Layer-1 snapshot once: only on the plain-not-recalled -> plain-recalled transition, never overwritten.
  const recall = existing.recall === undefined && observation.nativePayload !== undefined && existing.native !== undefined
    && !isRecalledNativeEnvelope(existing.native) && isNativePlainMessage(existing.native)
    && isRecalledNativeEnvelope(observation.nativePayload)
    ? { original: existing.native, recalledAt: new Date().toISOString() } : undefined;
  return { ...existing, message, ...(native === undefined ? {} : { native }), ...(recall === undefined ? {} : { recall }) };
}

type MessageRevisionRow = { message_id: string; text_content: string; raw: Record<string, unknown> | null; updated_ms: number | null };

/** Edit marker of the new observation: the live raw message and the native `_message` row. */
function observationEditMarker(observation: ExternalObservation): MessageEditMarker {
  const live = messageEditMarkerFromRaw(observation.livePayload?.raw);
  const native = messageEditMarkerFromNative(observation.nativePayload);
  const times = [live.updatedTime, native.updatedTime].filter((value): value is number => value !== null);
  return { edited: live.edited || native.edited, updatedTime: times.length > 0 ? Math.max(...times) : null };
}

/**
 * The prior version to keep before an edit overwrites it: only when the new version carries an edit marker,
 * both texts exist and differ, and the new content is not a recall.
 */
function messageRevisionRow(prior: { text_content: string | null; raw: Record<string, unknown> | null } | null | undefined,
  observation: ExternalObservation, projection: BridgeProjection): MessageRevisionRow | null {
  if (!prior || !observation.canonicalMessageId || prior.text_content === null || observation.text === null
    || prior.text_content === observation.text || projection.content?.type === 'unsent') return null;
  const marker = observationEditMarker(observation);
  if (!marker.edited) return null;
  return { message_id: observation.canonicalMessageId, text_content: prior.text_content, raw: prior.raw ?? null, updated_ms: marker.updatedTime };
}

async function insertMessageRevisions(client: PoolClient, accountId: string, rows: readonly MessageRevisionRow[]): Promise<void> {
  if (rows.length === 0) return;
  await client.query(`INSERT INTO message_revisions(revision_id,account_id,message_id,text_content,raw,revised_at)
    SELECT gen_random_uuid(),$1,row.message_id,row.text_content,row.raw,COALESCE(to_timestamp(row.updated_ms / 1000.0),now())
      FROM jsonb_to_recordset($2::jsonb) AS row(message_id text,text_content text,raw jsonb,updated_ms double precision)`,
  [accountId, JSON.stringify(rows)]);
}

function isNativePlainMessage(envelope: unknown): boolean {
  return isPlainRecord(envelope) && envelope.format === 2 && envelope.encoding === 'plain' && envelope.table === '_message';
}

/**
 * Authority of a source created before any Agent account existed: it records no administrator binding and is valid
 * only while no PRIMARY_ADMIN binding exists anywhere (the verified official identity is the sole authority).
 * Returns the superset of columns the authority checks read, with the binding fields mirroring the account's own
 * MID so the usual equality checks stay meaningful, or undefined when the no-Agent authority does not apply.
 */
async function noAgentAuthority(client: PoolClient, accountId: string, sourceId: string, generation: number) {
  const result = await client.query<{ mode_revision: string; cursor: Record<string, unknown> | null; own_mid: string | null;
    verified_account_mid: string; state: string; identity_digest: string; source_type: string; read_capability: boolean;
    product_role: string | null; source_transition_state: string; transition_state: string; connection_mode: string }>(
    `SELECT a.mode_revision,c.cursor,a.own_mid,s.verified_account_mid,s.state,s.identity_digest,s.source_type,s.read_capability,
      a.product_role,a.source_transition_state,a.source_transition_state AS transition_state,a.connection_mode
     FROM line_accounts a JOIN line_account_sources s
      ON s.account_id=a.account_id AND s.source_id=a.selected_source_id AND s.generation=a.selected_source_generation
     LEFT JOIN external_source_checkpoints c ON c.source_id=s.source_id AND c.account_id=a.account_id AND c.generation=s.generation
     WHERE a.account_id=$1 AND s.source_id=$2 AND s.generation=$3 AND s.source_type='EXTERNAL_MONITOR'
      AND s.admin_binding_account_id IS NULL AND s.read_capability=true
      AND NOT EXISTS (SELECT 1 FROM account_administrators WHERE role='PRIMARY_ADMIN')
     FOR UPDATE OF a,s`, [accountId, sourceId, generation]);
  const row = result.rows[0];
  if (!row) return undefined;
  return { ...row, source_state: row.state, admin_binding_account_id: 'no-agent', admin_binding_mid: row.own_mid, agent_own_mid: null,
    admin_binding_version: '1', agent_role: 'AGENT', current_admin_mid: row.own_mid, current_admin_version: '1' };
}

const PURGE_SOURCE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Returns the lowercase source ID. event_id holds the lowercase form, and a UUID has no LIKE wildcard, so the prefix needs no escape. */
function assertPurgeSourceId(sourceId: string): string {
  if (typeof sourceId !== 'string' || !PURGE_SOURCE_ID_PATTERN.test(sourceId)) throw new Error('Invalid external source ID');
  return sourceId.toLowerCase();
}

/**
 * Messages that one import inserted: event_id starts with `external:<source_id>:` (an UPDATE never changes event_id).
 * A message that an agent job, a work record or a todo refers to stays. $1 = account ID, $2 = event_id pattern.
 * The first LIKE repeats the predicate of the partial index messages_external_event_idx.
 */
const PURGEABLE_IMPORT_MESSAGE_SQL = `m.account_id=$1 AND m.event_id LIKE 'external:%' AND m.event_id LIKE $2
  AND NOT EXISTS (SELECT 1 FROM agent_jobs j WHERE j.account_id=m.account_id AND j.source_message_id=m.message_id)
  AND NOT EXISTS (SELECT 1 FROM work_record_messages w WHERE w.account_id=m.account_id AND w.chat_type=m.chat_type
    AND w.chat_id=m.chat_id AND w.message_id=m.message_id)
  AND NOT EXISTS (SELECT 1 FROM todos t WHERE t.account_id=m.account_id AND t.chat_type=m.chat_type AND t.chat_id=m.chat_id
    AND t.source_message_id=m.message_id)`;

async function countPurgeableMessages(client: PoolClient, accountId: string, sourceId: string): Promise<number> {
  const result = await client.query<{ count: string }>(`SELECT count(*)::text AS count FROM messages m WHERE ${PURGEABLE_IMPORT_MESSAGE_SQL}`,
    [accountId, `external:${sourceId}:%`]);
  return Number(result.rows[0]?.count ?? 0);
}

async function readPurgeFiles(client: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>, sourceId: string, limit: number): Promise<ExternalImportPurgeFile[]> {
  const result = await client.query(`SELECT root_kind,root_ref,relative_path FROM external_import_purge_files WHERE source_id=$1
    ORDER BY created_at,root_kind,root_ref,relative_path LIMIT $2`, [sourceId, limit]);
  return (result.rows as Array<{ root_kind: ExternalImportPurgeRootKind; root_ref: string; relative_path: string }>)
    .map((row) => ({ rootKind: row.root_kind, rootRef: row.root_ref, relativePath: row.relative_path }));
}

/** Runs the first purge stage that still has rows and returns the number of rows it deleted (0 = every stage is empty). */
async function purgeOneStage(client: PoolClient, accountId: string, sourceId: string, generation: number, limit: number): Promise<number> {
  const pattern = `external:${sourceId}:%`;
  // Protection rule (same as a foreign key): a creator of a reference to a message takes a KEY SHARE lock on the message row
  // (work_record_messages: its foreign key; todos: TodoRepository.add; agent_jobs: see the report of migration 168).
  // The SELECT ... FOR UPDATE below waits for such a creator. The DELETE is a new statement with a new snapshot (READ COMMITTED),
  // so it sees every reference that committed meanwhile.
  const batch = await client.query<{ message_id: string }>(
    `SELECT m.message_id FROM messages m WHERE ${PURGEABLE_IMPORT_MESSAGE_SQL} ORDER BY m.message_id LIMIT $3 FOR UPDATE OF m`,
    [accountId, pattern, limit]);
  if (batch.rows.length > 0) {
    const ids = batch.rows.map((row) => row.message_id);
    // Row locks in a fixed order: messages (above), attachments, thumbnail sources, storage jobs. A copy worker or a collector
    // that changes a path waits here, and then finds the row gone. The paths below are therefore final.
    const attachments = await client.query<{ attachment_id: string }>(
      'SELECT attachment_id FROM attachments WHERE account_id=$1 AND message_id=ANY($2::text[]) ORDER BY attachment_id FOR UPDATE', [accountId, ids]);
    const attachmentIds = attachments.rows.map((row) => row.attachment_id);
    await client.query('SELECT attachment_id FROM external_attachment_sources WHERE attachment_id=ANY($1::uuid[]) ORDER BY attachment_id FOR UPDATE', [attachmentIds]);
    await client.query('SELECT job_id FROM attachment_storage_jobs WHERE attachment_id=ANY($1::uuid[]) ORDER BY job_id FOR UPDATE', [attachmentIds]);
    // The paths enter the queue before the delete. The cascade of the delete removes the rows that hold them. Both run in this transaction.
    await client.query(`INSERT INTO external_import_purge_files(source_id,root_kind,root_ref,relative_path)
      SELECT DISTINCT $2::uuid,'primary_attachment','',a.relative_path FROM attachments a
      WHERE a.account_id=$1 AND a.message_id=ANY($3::text[]) AND a.relative_path IS NOT NULL
      ON CONFLICT DO NOTHING`, [accountId, sourceId, ids]);
    await client.query(`INSERT INTO external_import_purge_files(source_id,root_kind,root_ref,relative_path)
      SELECT DISTINCT $2::uuid,'primary_thumbnail','',s.thumbnail_relative_path FROM external_attachment_sources s
        JOIN attachments a ON a.attachment_id=s.attachment_id
      WHERE a.account_id=$1 AND a.message_id=ANY($3::text[]) AND s.thumbnail_relative_path IS NOT NULL
      ON CONFLICT DO NOTHING`, [accountId, sourceId, ids]);
    await client.query(`INSERT INTO external_import_purge_files(source_id,root_kind,root_ref,relative_path)
      SELECT DISTINCT $2::uuid,'secondary_chat_attachments',
        jsonb_build_object('accountId',j.account_id,'chatType',j.chat_type,'chatId',j.chat_id,'relativeRoot',f.relative_root)::text,
        j.target_relative_path
      FROM attachment_storage_jobs j JOIN attachments a ON a.attachment_id=j.attachment_id
        JOIN attachment_storage_folders f ON f.folder_id=j.folder_id
      WHERE a.account_id=$1 AND a.message_id=ANY($3::text[]) AND j.target_kind='secondary' AND j.status IN ('completed','claimed')
        AND j.target_relative_path IS NOT NULL AND f.placement='chat_attachments'
      ON CONFLICT DO NOTHING`, [accountId, sourceId, ids]);
    const removed = await client.query(`DELETE FROM messages m WHERE ${PURGEABLE_IMPORT_MESSAGE_SQL} AND m.message_id=ANY($3::text[])`,
      [accountId, pattern, ids]);
    // A different count means that a reference committed while this batch waited for a row lock. The transaction rolls back
    // (the queued paths too). The runner retries the batch.
    if (removed.rowCount !== ids.length) throw new ExternalImportPurgeBatchChangedError();
    return ids.length;
  }
  const conversationProtection = `NOT EXISTS (SELECT 1 FROM messages x WHERE x.account_id=c.account_id AND x.chat_type=c.chat_type AND x.chat_id=c.chat_id)
    AND NOT EXISTS (SELECT 1 FROM agent_jobs j WHERE j.account_id=c.account_id AND j.chat_type=c.chat_type AND j.chat_id=c.chat_id)
    AND NOT EXISTS (SELECT 1 FROM todos t WHERE t.account_id=c.account_id AND t.chat_type=c.chat_type AND t.chat_id=c.chat_id)
    AND NOT EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.account_id=c.account_id AND cm.chat_type=c.chat_type
      AND cm.chat_id=c.chat_id AND cm.created_by_source_id IS DISTINCT FROM $2::uuid)`;
  const runStage = async (stage: { sql: string; params: unknown[] }): Promise<number> => (await client.query(stage.sql, stage.params)).rowCount ?? 0;
  const early: Array<{ sql: string; params: unknown[] }> = [
    { sql: `DELETE FROM conversation_members WHERE ctid IN (SELECT ctid FROM conversation_members
        WHERE account_id=$1 AND created_by_source_id=$2::uuid LIMIT $3)`, params: [accountId, sourceId, limit] },
    { sql: `DELETE FROM line_contacts WHERE ctid IN (SELECT ctid FROM line_contacts
        WHERE account_id=$1 AND created_by_source_id=$2::uuid LIMIT $3)`, params: [accountId, sourceId, limit] },
  ];
  for (const stage of early) {
    const removed = await runStage(stage);
    if (removed > 0) return removed;
  }
  // Conversation stage. The delete cascades (checked in pg_constraint of the migrated schema) to conversation_members, messages,
  // agent_jobs, room_agent_policies, room_activation_requests and room_agent_grants. chat_folders (notes, links), agent_sessions,
  // albums and schedules have no foreign key to conversations, so they stay. Chat settings (room_*) may go with the chat.
  // Step 1: lock the marked chats that pass the checks (the lock blocks a member, message or job insert, which takes a KEY SHARE
  // lock on the chat row through its foreign key). The filter also keeps a chat that must stay out of the LIMIT window.
  // Step 2: a new statement deletes only the locked chats that still pass every check (it sees todos and jobs that committed meanwhile).
  // The stage waits while the file queue of this source has a row: the file runner finds the chat 附件 folder through the
  // conversation row, so the rows stay until every queued file is deleted. The later stages do not need the conversations.
  const filesPending = (await client.query('SELECT 1 FROM external_import_purge_files WHERE source_id=$1 LIMIT 1', [sourceId])).rowCount ?? 0;
  const locked = filesPending > 0 ? { rows: [] as Array<{ account_id: string; chat_type: string; chat_id: string }> }
    : await client.query<{ account_id: string; chat_type: string; chat_id: string }>(
      `SELECT c.account_id,c.chat_type,c.chat_id FROM conversations c
        WHERE c.account_id=$1 AND c.created_by_source_id=$2::uuid AND ${conversationProtection}
        ORDER BY c.chat_type,c.chat_id LIMIT $3 FOR UPDATE OF c`, [accountId, sourceId, limit]);
  if (locked.rows.length > 0) {
    const removed = await client.query(
      `DELETE FROM conversations c USING (SELECT * FROM jsonb_to_recordset($3::jsonb) AS k(chat_type text,chat_id text)) k
        WHERE c.account_id=$1 AND c.chat_type=k.chat_type AND c.chat_id=k.chat_id AND c.created_by_source_id=$2::uuid AND ${conversationProtection}`,
      [accountId, sourceId, JSON.stringify(locked.rows.map((row) => ({ chat_type: row.chat_type, chat_id: row.chat_id })))]);
    // A chat that gained a reference meanwhile stays. Progress is made when at least one chat went; otherwise the runner retries.
    if ((removed.rowCount ?? 0) > 0) return removed.rowCount ?? 0;
    throw new ExternalImportPurgeBatchChangedError();
  }
  const stages: Array<{ sql: string; params: unknown[] }> = [
    { sql: `DELETE FROM native_source_catalog_records WHERE ctid IN (SELECT ctid FROM native_source_catalog_records
        WHERE source_id=$1 AND generation=$2 LIMIT $3)`, params: [sourceId, generation, limit] },
    { sql: `DELETE FROM external_source_observations WHERE ctid IN (SELECT ctid FROM external_source_observations
        WHERE source_id=$1 AND generation=$2 LIMIT $3)`, params: [sourceId, generation, limit] },
    { sql: `DELETE FROM external_source_batches WHERE ctid IN (SELECT ctid FROM external_source_batches
        WHERE source_id=$1 AND generation=$2 LIMIT $3)`, params: [sourceId, generation, limit] },
  ];
  for (const stage of stages) {
    const removed = await runStage(stage);
    if (removed > 0) return removed;
  }
  return 0;
}

/** The same source-authority fence every external-monitor write takes (selected, ACTIVE, STABLE, verified MID, current revision). */
async function assertExternalSourceAuthority(client: PoolClient,
  input: { accountId: string; sourceId: string; generation: number; expectedModeRevision: number }): Promise<void> {
  const authority = await client.query<{ mode_revision: string; state: string; source_type: string;
    connection_mode: string; transition_state: string; own_mid: string | null; verified_account_mid: string;
    admin_binding_mid: string | null; current_admin_mid: string | null; admin_binding_version: string | null;
    current_admin_version: string | null; product_role: string | null; agent_role: string | null; read_capability: boolean }>(
    `SELECT a.mode_revision,s.state,s.source_type,a.connection_mode,a.source_transition_state AS transition_state,
      a.own_mid,s.verified_account_mid,s.admin_binding_mid,admin.user_id AS current_admin_mid,
      s.admin_binding_version,av.version AS current_admin_version,a.product_role,agent.product_role AS agent_role,s.read_capability
     FROM line_accounts a JOIN line_account_sources s ON s.account_id=a.account_id AND s.source_id=a.selected_source_id
      AND s.generation=a.selected_source_generation JOIN line_accounts agent ON agent.account_id=s.admin_binding_account_id
     JOIN account_administrators admin ON admin.agent_role='AGENT' AND admin.role='PRIMARY_ADMIN'
     JOIN account_administrator_versions av ON av.agent_role='AGENT'
     WHERE a.account_id=$1 AND s.source_id=$2 AND s.generation=$3 AND s.source_type='EXTERNAL_MONITOR'
     FOR UPDATE OF a,s,agent,admin,av`, [input.accountId, input.sourceId, input.generation]);
  const row = authority.rows[0] ?? await noAgentAuthority(client, input.accountId, input.sourceId, input.generation);
  if (!row || Number(row.mode_revision) !== input.expectedModeRevision || row.state !== 'ACTIVE'
    || row.source_type !== 'EXTERNAL_MONITOR' || row.connection_mode !== 'EXTERNAL_MONITOR' || row.transition_state !== 'STABLE'
    || row.own_mid !== row.verified_account_mid || row.own_mid !== row.admin_binding_mid || row.admin_binding_mid !== row.current_admin_mid
    || Number(row.admin_binding_version) !== Number(row.current_admin_version) || row.product_role !== 'PRIMARY_ADMIN'
    || row.agent_role !== 'AGENT' || !row.read_capability) throw new Error('External source authority is stale');
}


function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function supportsInitialPageBulkWrite(observations: ExternalObservation[]): boolean {
  if (new Set(observations.map((row) => row.canonicalMessageId)).size !== observations.length) return false;
  const conversationMetadata = new Map<string, { title: string | null; nativeMetadata: string | null }>();
  for (const row of observations) {
    const key = stableJson([row.chatType, row.chatId]);
    const prior = conversationMetadata.get(key);
    const title = row.conversationTitle ?? null;
    const nativeMetadata = row.nativeMetadata === undefined ? null : stableJson(row.nativeMetadata);
    if (prior && ((title !== null && prior.title !== null && title !== prior.title)
      || (nativeMetadata !== null && prior.nativeMetadata !== null && nativeMetadata !== prior.nativeMetadata))) return false;
    conversationMetadata.set(key, { title: title ?? prior?.title ?? null,
      nativeMetadata: nativeMetadata ?? prior?.nativeMetadata ?? null });
  }
  return true;
}

async function projectInitialPageBulk(client: PoolClient, input: ExternalObservationBatch,
  observations: ExternalObservation[]): Promise<{ projected: number; newlyProjected: number; changedMessages: ExternalChangedMessage[] }> {
  const ids = observations.map((row) => row.observationId);
  const priorRows = await client.query<{ observation_id: string; normalized_digest: string; status: string;
    canonical_message_id: string | null; normalized_payload: ExternalObservation; raw_native_payload: unknown }>(
    `SELECT o.observation_id,o.normalized_digest,o.status,o.canonical_message_id,o.normalized_payload,m.raw->'native' AS raw_native_payload
      FROM external_source_observations o LEFT JOIN messages m
       ON m.account_id=o.account_id AND m.message_id=o.canonical_message_id
      WHERE o.source_id=$1 AND o.generation=$2 AND o.observation_id=ANY($3::text[]) FOR UPDATE OF o`,
    [input.sourceId, input.generation, ids]);
  const priorById = new Map(priorRows.rows.map((row) => [row.observation_id, row]));
  observations = observations.map((observation) => mergeStoredNativeFields(observation,
    priorById.get(observation.observationId)?.normalized_payload, priorById.get(observation.observationId)?.raw_native_payload));
  const newObservations: ExternalObservation[] = [];
  let projected = 0;
  for (const observation of observations) {
    const prior = priorById.get(observation.observationId);
    if (!prior) {
      newObservations.push(observation);
      continue;
    }
    const priorPayload = prior.normalized_payload ?? {};
    const allowedNativeRefresh = Boolean(observation.nativePayload || observation.nativeStickerMetadata
      || priorPayload.nativePayload || priorPayload.nativeStickerMetadata)
      && prior.canonical_message_id === observation.canonicalMessageId;
    if ((prior.normalized_digest !== canonicalDigest(observation) && !allowedNativeRefresh) || prior.status === 'CONFLICT') {
      throw new Error('External initial import page contains a conflict');
    }
    if (prior.status !== 'PROJECTED') throw new Error('External initial import found a staged observation');
    if (allowedNativeRefresh && (prior.normalized_digest !== canonicalDigest(observation)
      || nativeFieldsDiffer(priorPayload, observation))) {
      await client.query(`UPDATE external_source_observations SET batch_id=$4,normalized_digest=$5,normalized_payload=$6::jsonb
        WHERE source_id=$1 AND generation=$2 AND observation_id=$3`,
      [input.sourceId, input.generation, observation.observationId, input.batchId, canonicalDigest(observation), stableJson(observation)]);
    }
    projected++;
  }
  if (newObservations.length === 0) {
    const updatedNames = await upsertCommunityMemberNames(client, input.accountId, observations, input.sourceId);
    const changedMessages = await upsertExternalMessagePage(client, input.accountId, input.sourceId, observations);
    changedMessages.push(...observations
      .filter((row) => {
        const key = communityMemberKey(row);
        return row.canonicalMessageId && key !== null && updatedNames.has(key);
      })
      .map((row) => ({ chatType: row.chatType, chatId: row.chatId, messageId: row.canonicalMessageId! })));
    addUniqueChangedMessages(changedMessages, await updateExternalMentionRanges(client, input.accountId, observations));
    return { projected, newlyProjected: 0, changedMessages };
  }

  const observationRows = newObservations.map((observation) => ({ observation_id: observation.observationId,
    canonical_message_id: observation.canonicalMessageId, normalized_digest: canonicalDigest(observation),
    normalized_payload: observation }));
  const staged = await client.query<{ observation_id: string }>(`INSERT INTO external_source_observations(source_id,account_id,generation,
      observation_id,batch_id,canonical_message_id,normalized_digest,normalized_payload,status)
    SELECT $1,$2,$3,row.observation_id,$4,row.canonical_message_id,row.normalized_digest,row.normalized_payload,'STAGED'
      FROM jsonb_to_recordset($5::jsonb) AS row(observation_id text,canonical_message_id text,normalized_digest text,normalized_payload jsonb)
    ON CONFLICT (source_id,generation,observation_id) DO NOTHING RETURNING observation_id`,
  [input.sourceId, input.accountId, input.generation, input.batchId, JSON.stringify(observationRows)]);
  if (staged.rowCount !== newObservations.length) throw new Error('External initial import observation changed during page write');

  const conversations = new Map<string, { chat_type: string; chat_id: string; title: string | null; native_metadata: unknown | null }>();
  for (const observation of newObservations) {
    const key = stableJson([observation.chatType, observation.chatId]);
    const row = conversations.get(key) ?? { chat_type: observation.chatType, chat_id: observation.chatId, title: null, native_metadata: null };
    if (observation.conversationTitle != null) row.title = observation.conversationTitle;
    if (observation.nativeMetadata !== undefined) row.native_metadata = observation.nativeMetadata;
    conversations.set(key, row);
  }
  const conversationRows = [...conversations.values()];
  const insertedConversations = await client.query<{ chat_type: string; chat_id: string }>(`INSERT INTO conversations(account_id,chat_type,chat_id,title,native_metadata,created_by_source_id)
    SELECT $1,row.chat_type,row.chat_id,COALESCE(row.title,''),COALESCE(row.native_metadata,
      '{"midType":null,"parentChatId":null,"communityId":null}'::jsonb),$3::uuid
      FROM jsonb_to_recordset($2::jsonb) AS row(chat_type text,chat_id text,title text,native_metadata jsonb)
    ON CONFLICT(account_id,chat_type,chat_id) DO NOTHING RETURNING chat_type,chat_id`,
  [input.accountId, JSON.stringify(conversationRows), input.sourceId]);
  const changedConversationKeys = new Set(insertedConversations.rows.map((row) => stableJson([row.chat_type, row.chat_id])));
  const conversationUpdates = conversationRows.filter((row) => row.title !== null || row.native_metadata !== null);
  if (conversationUpdates.length > 0) {
    const updatedConversations = await client.query<{ chat_type: string; chat_id: string }>(`UPDATE conversations AS conversation SET
        title=CASE WHEN supplied.title IS NULL THEN conversation.title ELSE supplied.title END,
        native_metadata=CASE WHEN supplied.native_metadata IS NULL THEN conversation.native_metadata ELSE supplied.native_metadata END,
        updated_at=now()
      FROM jsonb_to_recordset($1::jsonb) AS supplied(chat_type text,chat_id text,title text,native_metadata jsonb)
      WHERE conversation.account_id=$2 AND conversation.chat_type=supplied.chat_type AND conversation.chat_id=supplied.chat_id
        AND ((supplied.title IS NOT NULL AND conversation.title IS DISTINCT FROM supplied.title)
          OR (supplied.native_metadata IS NOT NULL AND conversation.native_metadata IS DISTINCT FROM supplied.native_metadata))
      RETURNING conversation.chat_type,conversation.chat_id`, [JSON.stringify(conversationUpdates), input.accountId]);
    for (const row of updatedConversations.rows) changedConversationKeys.add(stableJson([row.chat_type, row.chat_id]));
  }

  const updatedNames = await upsertCommunityMemberNames(client, input.accountId, observations, input.sourceId);

  const messageChanged = await upsertExternalMessagePage(client, input.accountId, input.sourceId, observations);
  const changedMentionMessages = await updateExternalMentionRanges(client, input.accountId, observations);
  await client.query(`INSERT INTO message_source_provenance(account_id,message_id,source_id,generation,observation_id,origin,redacted)
    SELECT $1,row.message_id,$2,$3,row.observation_id,'EXTERNAL_MONITOR',true
      FROM jsonb_to_recordset($4::jsonb) AS row(message_id text,observation_id text)
    ON CONFLICT DO NOTHING`, [input.accountId, input.sourceId, input.generation, JSON.stringify(newObservations.map((row) => ({
    message_id: row.canonicalMessageId, observation_id: row.observationId }))) ]);
  const projectedRows = await client.query(`UPDATE external_source_observations SET status='PROJECTED'
    WHERE source_id=$1 AND generation=$2 AND observation_id=ANY($3::text[]) AND status='STAGED'`,
  [input.sourceId, input.generation, newObservations.map((row) => row.observationId)]);
  if (projectedRows.rowCount !== newObservations.length) throw new Error('External initial import observation projection changed during page write');
  const changedMessageKeys = new Set(messageChanged.map((row) => stableJson([row.chatType, row.chatId, row.messageId])));
  const changed: ExternalChangedMessage[] = observations.flatMap((observation) => {
    const key = stableJson([observation.chatType, observation.chatId, observation.canonicalMessageId]);
    if (!observation.canonicalMessageId || (!changedMessageKeys.has(key)
      && !changedConversationKeys.has(stableJson([observation.chatType, observation.chatId])))) return [];
    return [{ chatType: observation.chatType, chatId: observation.chatId, messageId: observation.canonicalMessageId }];
  });
  addNameChangedMessages(changed, observations, updatedNames);
  addUniqueChangedMessages(changed, changedMentionMessages);
  return { projected: projected + newObservations.length, newlyProjected: newObservations.length, changedMessages: changed };
}

async function upsertExternalMessagePage(client: PoolClient, accountId: string, sourceId: string,
  observations: ExternalObservation[]): Promise<ExternalChangedMessage[]> {
  const eligible = observations.filter((row) => row.canonicalMessageId !== null);
  if (eligible.length === 0) return [];
  const ids = eligible.map((row) => row.canonicalMessageId!);
  const existing = await client.query<{ message_id: string; chat_type: ChatType; chat_id: string; sender_id: string; kind: string;
    text_content: string | null; content: MessageContent | null; content_rule_version: number; reply_to_message_id: string | null;
    occurred_at: Date | string; raw: Record<string, unknown> | null }>(
    `SELECT message_id,chat_type,chat_id,sender_id,kind,text_content,content,content_rule_version,reply_to_message_id,occurred_at,raw FROM messages
      WHERE account_id=$1 AND message_id=ANY($2::text[]) FOR UPDATE`, [accountId, ids]);
  const priorById = new Map(existing.rows.map((row) => [row.message_id, row]));
  const eventNames = new Map<string, ReadonlyMap<string, string> | undefined>();
  for (const observation of eligible) eventNames.set(observation.canonicalMessageId!, await chatEventNames(client, accountId, observation));
  const revisions: MessageRevisionRow[] = [];
  const writes = eligible.flatMap((observation) => {
    const prior = priorById.get(observation.canonicalMessageId!);
    const raw = buildExternalMessageRaw(prior?.raw ?? {}, observation);
    const projection = bridgeProjection(observation, prior, eventNames.get(observation.canonicalMessageId!));
    const changed = !prior || prior.chat_type !== observation.chatType || prior.chat_id !== observation.chatId
      || prior.sender_id !== observation.senderId || prior.kind !== projection.kind || prior.text_content !== observation.text
      || !projectionMatches(prior, projection)
      || new Date(prior.occurred_at).getTime() !== new Date(observation.occurredAt).getTime()
      || stableJson(prior.raw ?? {}) !== stableJson(raw);
    const revision = changed ? messageRevisionRow(prior, observation, projection) : null;
    if (revision) revisions.push(revision);
    return changed ? [{ message_id: observation.canonicalMessageId, observation_id: observation.observationId,
      chat_type: observation.chatType, chat_id: observation.chatId, sender_id: observation.senderId,
      kind: projection.kind, text_content: observation.text, content: projection.content,
      content_rule_version: projection.version, reply_to_message_id: projection.replyToMessageId,
      occurred_at: observation.occurredAt, raw }] : [];
  });
  await insertMessageRevisions(client, accountId, revisions);
  if (writes.length > 0) await client.query(`INSERT INTO messages(account_id,message_id,event_id,chat_type,chat_id,sender_id,kind,text_content,content,
      content_rule_version,reply_to_message_id,mention_ids,mention_ranges,ingestion_source,occurred_at,raw)
    SELECT $1,row.message_id,'external:' || $2 || ':' || row.observation_id,row.chat_type,row.chat_id,row.sender_id,row.kind,row.text_content,row.content,
      row.content_rule_version,row.reply_to_message_id,'[]'::jsonb,'[]'::jsonb,'history',row.occurred_at::timestamptz,row.raw
      FROM jsonb_to_recordset($3::jsonb) AS row(message_id text,observation_id text,chat_type text,chat_id text,sender_id text,
        kind text,text_content text,content jsonb,content_rule_version integer,reply_to_message_id text,occurred_at text,raw jsonb)
    ON CONFLICT(account_id,message_id) DO UPDATE SET chat_type=EXCLUDED.chat_type,chat_id=EXCLUDED.chat_id,
      sender_id=EXCLUDED.sender_id,kind=EXCLUDED.kind,
      text_content=CASE WHEN EXCLUDED.content->>'type'='unsent' THEN messages.text_content ELSE EXCLUDED.text_content END,content=EXCLUDED.content,
      content_rule_version=EXCLUDED.content_rule_version,reply_to_message_id=EXCLUDED.reply_to_message_id,occurred_at=EXCLUDED.occurred_at,raw=EXCLUDED.raw`,
  [accountId, sourceId, JSON.stringify(writes)]);
  await upsertExternalAttachments(client, accountId, eligible);
  return writes.map((row) => ({ chatType: row.chat_type, chatId: row.chat_id, messageId: row.message_id! }));
}

async function upsertExternalAttachments(client: PoolClient, accountId: string, observations: ExternalObservation[],
  externalSource = true): Promise<void> {
  const rows = observations.flatMap((row) => row.canonicalMessageId && row.attachments
    ? row.attachments.map((attachment) => ({ message_id: row.canonicalMessageId!, chat_type: row.chatType,
      chat_id: row.chatId, external_attachment_id: attachment.id, kind: attachment.kind,
      name: attachment.name, mime_type: attachment.mimeType, size_bytes: attachment.sizeBytes })) : []);
  if (rows.length === 0) return;
  await client.query(`INSERT INTO attachments(external_attachment_id,account_id,chat_type,chat_id,message_id,kind,name,mime_type,size_bytes,error)
    SELECT row.external_attachment_id,$1,row.chat_type,row.chat_id,row.message_id,row.kind,row.name,row.mime_type,row.size_bytes,
      CASE WHEN $3::boolean THEN 'EXTERNAL_SOURCE_DOWNLOAD_UNAVAILABLE' END
      FROM jsonb_to_recordset($2::jsonb) AS row(external_attachment_id text,chat_type text,chat_id text,message_id text,
        kind text,name text,mime_type text,size_bytes bigint)
    ON CONFLICT(account_id,chat_type,chat_id,message_id,external_attachment_id) DO UPDATE SET
      kind=EXCLUDED.kind,name=COALESCE(EXCLUDED.name,attachments.name),mime_type=COALESCE(EXCLUDED.mime_type,attachments.mime_type),
      size_bytes=CASE WHEN attachments.status='ready' THEN attachments.size_bytes ELSE COALESCE(EXCLUDED.size_bytes,attachments.size_bytes) END,updated_at=now()
    WHERE attachments.kind IS DISTINCT FROM EXCLUDED.kind OR (EXCLUDED.name IS NOT NULL AND attachments.name IS DISTINCT FROM EXCLUDED.name)
      OR (EXCLUDED.mime_type IS NOT NULL AND attachments.mime_type IS DISTINCT FROM EXCLUDED.mime_type)
      OR (attachments.status<>'ready' AND EXCLUDED.size_bytes IS NOT NULL AND attachments.size_bytes IS DISTINCT FROM EXCLUDED.size_bytes)`,
  [accountId, JSON.stringify(rows), externalSource]);
}

function communityMemberKey(observation: ExternalObservation): string | null {
  if ((observation.chatType !== 'community' && observation.chatType !== 'thread') || !observation.senderId
    || ((!observation.senderName || observation.senderName.length > 256 || observation.senderName.trim().length === 0
      || observation.senderName.includes('\0')) && !normalizeNativePicturePath(observation.senderPicturePath))) return null;
  return stableJson([observation.chatType, observation.chatId, observation.senderId]);
}

/** `createdBySourceId` marks only the rows that this call inserts. A conflict update never changes it. */
export async function upsertCommunityMemberNames(client: PoolClient, accountId: string,
  observations: ExternalObservation[], createdBySourceId: string | null = null): Promise<Set<string>> {
  const names = new Map<string, { chat_type: string; chat_id: string; member_id: string; display_name: string | null; picture_path: string | null }>();
  for (const observation of observations) {
    const key = communityMemberKey(observation);
    if (!key) continue;
    names.set(key, { chat_type: observation.chatType, chat_id: observation.chatId,
      member_id: observation.senderId, display_name: observation.senderName ?? null,
      picture_path: normalizeNativePicturePath(observation.senderPicturePath) });
  }
  if (names.size === 0) return new Set();
  const updated = await client.query<{ chat_type: string; chat_id: string; member_id: string }>(`INSERT INTO conversation_members(
      account_id,chat_type,chat_id,member_id,display_name,picture_path,created_by_source_id)
    SELECT $1,row.chat_type,row.chat_id,row.member_id,row.display_name,row.picture_path,$3::uuid
      FROM jsonb_to_recordset($2::jsonb) AS row(chat_type text,chat_id text,member_id text,display_name text,picture_path text)
    ON CONFLICT(account_id,chat_type,chat_id,member_id) DO UPDATE SET
      display_name=COALESCE(EXCLUDED.display_name,conversation_members.display_name),
      picture_path=COALESCE(EXCLUDED.picture_path,conversation_members.picture_path),updated_at=now()
      WHERE conversation_members.display_name IS DISTINCT FROM COALESCE(EXCLUDED.display_name,conversation_members.display_name)
        OR conversation_members.picture_path IS DISTINCT FROM COALESCE(EXCLUDED.picture_path,conversation_members.picture_path)
    RETURNING chat_type,chat_id,member_id`, [accountId, JSON.stringify([...names.values()]), createdBySourceId]);
  return new Set(updated.rows.map((row) => stableJson([row.chat_type, row.chat_id, row.member_id])));
}

function addNameChangedMessages(target: ExternalChangedMessage[], observations: ExternalObservation[],
  updatedNames: Set<string>): void {
  const changed = new Set(target.map((row) => stableJson([row.chatType, row.chatId, row.messageId])));
  for (const observation of observations) {
    const memberKey = communityMemberKey(observation);
    if (!observation.canonicalMessageId || memberKey === null || !updatedNames.has(memberKey)) continue;
    const key = stableJson([observation.chatType, observation.chatId, observation.canonicalMessageId]);
    if (changed.has(key)) continue;
    target.push({ chatType: observation.chatType, chatId: observation.chatId, messageId: observation.canonicalMessageId });
    changed.add(key);
  }
}

async function updateExternalMentionRanges(client: PoolClient, accountId: string,
  observations: ExternalObservation[]): Promise<ExternalChangedMessage[]> {
  const updates = new Map<string, { chat_type: string; chat_id: string; message_id: string;
    mention_ranges: MentionRange[]; mention_ids: string[] }>();
  for (const observation of observations) {
    if (!observation.canonicalMessageId || (!Array.isArray(observation.mentionRanges) && observation.mentionIds === undefined)) continue;
    const mentionRanges = Array.isArray(observation.mentionRanges) ? observation.mentionRanges as MentionRange[] : [];
    const key = stableJson([observation.chatType, observation.chatId, observation.canonicalMessageId]);
    updates.set(key, { chat_type: observation.chatType, chat_id: observation.chatId, message_id: observation.canonicalMessageId,
      mention_ranges: mentionRanges, mention_ids: observation.mentionIds ?? [...new Set(mentionRanges.map((range) => range.userId))] });
  }
  if (updates.size === 0) return [];
  const changed = await client.query<{ chat_type: ChatType; chat_id: string; message_id: string }>(`UPDATE messages AS message SET
      mention_ranges=supplied.mention_ranges,mention_ids=supplied.mention_ids
    FROM jsonb_to_recordset($2::jsonb) AS supplied(chat_type text,chat_id text,message_id text,mention_ranges jsonb,mention_ids jsonb)
    WHERE message.account_id=$1 AND message.chat_type=supplied.chat_type AND message.chat_id=supplied.chat_id
      AND message.message_id=supplied.message_id
      AND (message.mention_ranges IS DISTINCT FROM supplied.mention_ranges OR message.mention_ids IS DISTINCT FROM supplied.mention_ids)
    RETURNING message.chat_type,message.chat_id,message.message_id`, [accountId, JSON.stringify([...updates.values()])]);
  return changed.rows.map((row) => ({ chatType: row.chat_type, chatId: row.chat_id, messageId: row.message_id }));
}

function addUniqueChangedMessages(target: ExternalChangedMessage[], additions: ExternalChangedMessage[]): void {
  const changed = new Set(target.map((row) => stableJson([row.chatType, row.chatId, row.messageId])));
  for (const row of additions) {
    const key = stableJson([row.chatType, row.chatId, row.messageId]);
    if (changed.has(key)) continue;
    target.push(row);
    changed.add(key);
  }
}

async function upsertCanonicalLineMessage(client: PoolClient, accountId: string, sourceId: string,
  observation: ExternalObservation, ingestionSource: 'live' | 'history' = 'history', externalSource = true,
  markCreatedBySource = externalSource): Promise<boolean> {
  if (!observation.canonicalMessageId) throw new Error('External observation has no canonical message ID');
  // created_by_source_id is written only by this INSERT, and only for an external write on the monitored account.
  const conversation = await client.query(`INSERT INTO conversations(account_id,chat_type,chat_id,title,native_metadata,created_by_source_id)
    VALUES ($1,$2,$3,COALESCE($4,''),COALESCE($5::jsonb,'{"midType":null,"parentChatId":null,"communityId":null}'::jsonb),$6::uuid)
    ON CONFLICT(account_id,chat_type,chat_id) DO UPDATE SET
      title=CASE WHEN $4::text IS NULL THEN conversations.title ELSE $4 END,
      native_metadata=CASE WHEN $5::jsonb IS NULL THEN conversations.native_metadata ELSE $5::jsonb END,
      updated_at=CASE WHEN ($4::text IS NOT NULL AND conversations.title IS DISTINCT FROM $4)
        OR ($5::jsonb IS NOT NULL AND conversations.native_metadata IS DISTINCT FROM $5::jsonb)
        THEN now() ELSE conversations.updated_at END
    WHERE ($4::text IS NOT NULL AND conversations.title IS DISTINCT FROM $4)
      OR ($5::jsonb IS NOT NULL AND conversations.native_metadata IS DISTINCT FROM $5::jsonb)
    RETURNING 1`, [accountId, observation.chatType, observation.chatId, observation.conversationTitle ?? null,
    observation.nativeMetadata === undefined ? null : JSON.stringify(observation.nativeMetadata), markCreatedBySource ? sourceId : null]);
  const conversationChanged = (conversation.rowCount ?? 0) > 0;
  if (await canonicalLineMessageMatches(client, accountId, observation)) {
    await upsertExternalAttachments(client, accountId, [observation], externalSource);
    const mentionChanged = await updateExternalMentionRanges(client, accountId, [observation]);
    return conversationChanged || mentionChanged.length > 0;
  }
  const existingRaw = await client.query<{ raw: Record<string, unknown> | null; content: MessageContent | null;
    content_rule_version: number; reply_to_message_id: string | null; text_content: string | null }>(
    'SELECT raw,content,content_rule_version,reply_to_message_id,text_content FROM messages WHERE account_id=$1 AND message_id=$2 FOR UPDATE',
    [accountId, observation.canonicalMessageId]);
  const raw = buildExternalMessageRaw(existingRaw.rows[0]?.raw ?? {}, observation);
  const projection = bridgeProjection(observation, existingRaw.rows[0], await chatEventNames(client, accountId, observation));
  const revision = messageRevisionRow(existingRaw.rows[0], observation, projection);
  if (revision) await insertMessageRevisions(client, accountId, [revision]);
  await client.query(`INSERT INTO messages(account_id,message_id,event_id,chat_type,chat_id,sender_id,kind,text_content,content,content_rule_version,
    reply_to_message_id,mention_ids,mention_ranges,ingestion_source,occurred_at,raw)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,'[]'::jsonb,'[]'::jsonb,$14,$12::timestamptz,$13::jsonb)
    ON CONFLICT (account_id,message_id) DO UPDATE SET chat_type=EXCLUDED.chat_type,chat_id=EXCLUDED.chat_id,
      sender_id=EXCLUDED.sender_id,kind=EXCLUDED.kind,
      text_content=CASE WHEN EXCLUDED.content->>'type'='unsent' THEN messages.text_content ELSE EXCLUDED.text_content END,content=EXCLUDED.content,
      content_rule_version=EXCLUDED.content_rule_version,reply_to_message_id=EXCLUDED.reply_to_message_id,
      occurred_at=EXCLUDED.occurred_at,raw=EXCLUDED.raw`,
  [accountId, observation.canonicalMessageId, observation.livePayload?.eventId ?? `external:${sourceId}:${observation.observationId}`,
    observation.chatType, observation.chatId, observation.senderId, projection.kind, observation.text,
    projection.content === null ? null : JSON.stringify(projection.content), projection.version, projection.replyToMessageId,
    observation.occurredAt, JSON.stringify(raw), ingestionSource]);
  await upsertExternalAttachments(client, accountId, [observation], externalSource);
  await updateExternalMentionRanges(client, accountId, [observation]);
  return true;
}
