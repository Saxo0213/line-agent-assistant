import type { Pool } from 'pg';
import { diagnosticFailure } from '@line-agent/contracts';
import { EXTERNAL_BRIDGE_AUTO_MAX_AGE_MS, EXTERNAL_BRIDGE_RECOVERED_MAX_AGE_MS } from '../../services/attachment-service.js';
import type { OperationalAudit } from '../../services/operational-audit.js';
import { bridgeDiagnosticFailure } from '../../services/official-download-bridge/errors.js';
import { createLocalCollectRetry, type LocalCollectRetry } from './local-collect-retry.js';

const LOCAL_COLLECT_RETRY_CODES: ReadonlySet<string> = new Set([
  'LOCAL_CACHE_HMAC_FAILED', 'LOCAL_CACHE_NOT_CACHED', 'LOCAL_CACHE_KEY_MISSING', 'LOCAL_CACHE_FORMAT_INVALID',
]);

type ChangedMessages = ReadonlyArray<{ chatType: string; chatId: string; messageId: string }>;

export interface ExternalAttachmentsDeps {
  options: { pool: Pool; audit?: OperationalAudit };
  runtime: { isClosing(): boolean };
  /** The attachment service is assigned once, before this module is created. */
  attachmentService: {
    verifyNewExternalAttachment(attachmentId: string): Promise<void>;
    collectFromOfficialCache(attachmentId: string): Promise<unknown>;
    /** True when the last cache run of the attachment returned null only because a bridge download was in flight. It clears the mark. */
    takeCacheSkippedByBridgeDownload?(attachmentId: string): boolean;
    verifyRecoveredExternalAttachment(attachmentId: string): Promise<void>;
  };
  /** Late-bound: the download bridge is created only when a bridge root exists. */
  downloadBridge: () => {
    status(): { accountId: string | null; state: string; identity?: string };
    proveIdentity(messageId: string): Promise<unknown>;
  } | undefined;
}

export interface ExternalAttachments {
  queueNewExternalAttachments(accountId: string, changed: ChangedMessages): Promise<void>;
  collectNewExternalAttachmentsLocally(accountId: string, changed: ChangedMessages): Promise<void>;
  sweepRecoveredExternalAttachments(accountId: string, signal: AbortSignal): Promise<void>;
  queueBridgeIdentityProof(accountId: string, ownMid: string, changed: ChangedMessages): Promise<void>;
  /** Stops the local collection retry timer and drops its pending entries. */
  dispose(): void;
}

/** Owns the attachment checks that run after an External Monitor page commit. */
export function createExternalAttachments(deps: ExternalAttachmentsDeps): ExternalAttachments {
  const { options, runtime, attachmentService } = deps;

  /**
   * Local collection retry. A new video can have its thumbnail in the official cache only a few seconds after the message row.
   * Retry 10 s and 60 s after the first run, only for these result codes. One shared timer. No network.
   */
  // A null result also retries when a bridge download of the attachment was in flight: the cache run was skipped, not finished.
  const isRetryResult = (attachmentId: string, code: unknown): boolean => (typeof code === 'string' && LOCAL_COLLECT_RETRY_CODES.has(code))
    || (code === null && attachmentService.takeCacheSkippedByBridgeDownload?.(attachmentId) === true);
  const localCollectRetry: LocalCollectRetry = createLocalCollectRetry({
    delaysMs: [10_000, 60_000],
    maxPending: 200,
    isClosing: () => runtime.isClosing(),
    run: async (attachmentId, attempt, startedAt) => {
      try {
        const code = await attachmentService.collectFromOfficialCache(attachmentId);
        if (isRetryResult(attachmentId, code)) localCollectRetry.schedule(attachmentId, attempt, startedAt);
      } catch { /* A retry error ends that retry only. */ }
    },
  });

  /**
   * New External Monitor attachments of the Primary Admin: after the page commit, verify them against the extension store.
   * The verification runs with the download switches on or off. It reads local extension memory only.
   * The attachment service downloads through the bridge only after a `match`, with both switches on, for a queued image, video or file
   * that is not older than the new-message limit. It never runs inside the ingest transaction. Errors never reach the monitor.
   */
  const queueNewExternalAttachments = async (accountId: string, changed: ReadonlyArray<{ chatType: string; chatId: string; messageId: string }>): Promise<void> => {
    if (runtime.isClosing() ||changed.length === 0) return;
    try {
      const rows = await options.pool.query<{ attachment_id: string }>(
        `SELECT a.attachment_id FROM attachments a JOIN messages m ON m.account_id=a.account_id AND m.chat_type=a.chat_type
           AND m.chat_id=a.chat_id AND m.message_id=a.message_id
         WHERE a.account_id=$1 AND a.status='queued' AND a.kind IN ('image','video','file') AND a.chat_type IN ('direct','group','room')
           AND (a.chat_type,a.chat_id,a.message_id) IN (SELECT * FROM unnest($2::text[],$3::text[],$4::text[]))
           AND m.occurred_at >= now() - ($5::integer * interval '1 millisecond')
           AND EXISTS (SELECT 1 FROM line_accounts la WHERE la.account_id=a.account_id AND la.product_role='PRIMARY_ADMIN')
           AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR')`,
        [accountId, changed.map((row) => row.chatType), changed.map((row) => row.chatId), changed.map((row) => row.messageId), EXTERNAL_BRIDGE_AUTO_MAX_AGE_MS]);
      // The bridge verification starts at once. A local success makes the row `ready`. The bridge download then stops at its status guard
      // (the claim needs `queued` or `failed`).
      for (const row of rows.rows) void attachmentService.verifyNewExternalAttachment(row.attachment_id).catch(() => undefined);
    } catch { /* A queue error must not change monitoring. The row waits for a user click. */ }
  };

  /**
   * Local official cache collection for the new External Monitor attachments of the Primary Admin (image, video, audio and file).
   * It uses the same account, source and new-message conditions as the bridge query above, with more kinds. It runs in parallel with the bridge.
   * It never runs inside the ingest transaction. Errors never reach the monitor.
   */
  const collectNewExternalAttachmentsLocally = async (accountId: string, changed: ReadonlyArray<{ chatType: string; chatId: string; messageId: string }>): Promise<void> => {
    if (runtime.isClosing() ||changed.length === 0) return;
    try {
      const rows = await options.pool.query<{ attachment_id: string }>(
        `SELECT a.attachment_id FROM attachments a JOIN messages m ON m.account_id=a.account_id AND m.chat_type=a.chat_type
           AND m.chat_id=a.chat_id AND m.message_id=a.message_id
         WHERE a.account_id=$1 AND a.status='queued' AND a.kind IN ('image','video','audio','file') AND a.chat_type IN ('direct','group','room','community')
           AND (a.chat_type,a.chat_id,a.message_id) IN (SELECT * FROM unnest($2::text[],$3::text[],$4::text[]))
           AND m.occurred_at >= now() - ($5::integer * interval '1 millisecond')
           AND EXISTS (SELECT 1 FROM line_accounts la WHERE la.account_id=a.account_id AND la.product_role='PRIMARY_ADMIN')
           AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR')`,
        [accountId, changed.map((row) => row.chatType), changed.map((row) => row.chatId), changed.map((row) => row.messageId), EXTERNAL_BRIDGE_AUTO_MAX_AGE_MS]);
      for (const row of rows.rows) {
        const startedAt = Date.now();
        void attachmentService.collectFromOfficialCache(row.attachment_id)
          .then((code) => { if (isRetryResult(row.attachment_id, code)) localCollectRetry.schedule(row.attachment_id, 0, startedAt); })
          .catch(() => undefined);
      }
    } catch { /* A collection error must not change monitoring. The row waits for the sweep or a user click. */ }
  };

  /**
   * Recovered (backlog) External Monitor attachments of the Primary Admin. The first complete polling round is archive-only,
   * so those rows get no new-message verification. After that round, verify the queued rows of the last 7 days one after another.
   * The attachment service downloads only after a `match`, with both switches on. It reads local extension memory only.
   * Errors never reach the monitor.
   */
  const sweepRecoveredExternalAttachments = async (accountId: string, signal: AbortSignal): Promise<void> => {
    if (runtime.isClosing() ||signal.aborted) return;
    try {
      const rows = await options.pool.query<{ attachment_id: string }>(
        `SELECT a.attachment_id FROM attachments a JOIN messages m ON m.account_id=a.account_id AND m.chat_type=a.chat_type
           AND m.chat_id=a.chat_id AND m.message_id=a.message_id
         WHERE a.account_id=$1 AND a.status='queued' AND a.kind IN ('image','video','file') AND a.chat_type IN ('direct','group','room')
           AND m.occurred_at >= now() - ($2::integer * interval '1 millisecond')
           AND EXISTS (SELECT 1 FROM line_accounts la WHERE la.account_id=a.account_id AND la.product_role='PRIMARY_ADMIN')
           AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR')
         ORDER BY m.occurred_at DESC LIMIT 200`,
        [accountId, EXTERNAL_BRIDGE_RECOVERED_MAX_AGE_MS]);
      for (const row of rows.rows) {
        if (runtime.isClosing() ||signal.aborted) return;
        await attachmentService.verifyRecoveredExternalAttachment(row.attachment_id).catch(() => undefined);
      }
    } catch { /* A sweep error must not change monitoring. The row waits for a user click. */ }
  };

  /**
   * Identity proof of the download bridge. After the page commit, take the new messages that the Primary Admin sent.
   * The extension store must hold the same message with the same sender as the logged-in Chrome account.
   * It reads local extension memory only. It never waits in the commit path. Errors never reach the monitor.
   */
  const queueBridgeIdentityProof = async (accountId: string, ownMid: string, changed: ReadonlyArray<{ chatType: string; chatId: string; messageId: string }>): Promise<void> => {
    const downloadBridge = deps.downloadBridge();
    if (runtime.isClosing() ||changed.length === 0 || !downloadBridge) return;
    const status = downloadBridge.status();
    if (status.accountId !== accountId || status.state !== 'logged_in' || status.identity !== 'pending') return;
    try {
      const rows = await options.pool.query<{ message_id: string }>(
        `SELECT m.message_id FROM messages m
         WHERE m.account_id=$1 AND m.sender_id=$2 AND m.chat_type IN ('direct','group','room')
           AND m.kind IN ('text','sticker','image','video','audio','file') -- The extension stores an own message from another device: handler kS (SEND_MESSAGE) for non-media, handler MS (SEND_CONTENT) for media.
           AND (m.chat_type,m.chat_id,m.message_id) IN (SELECT * FROM unnest($3::text[],$4::text[],$5::text[]))
           AND m.occurred_at >= now() - ($6::integer * interval '1 millisecond')
         ORDER BY m.occurred_at DESC LIMIT 5`,
        [accountId, ownMid, changed.map((row) => row.chatType), changed.map((row) => row.chatId), changed.map((row) => row.messageId), EXTERNAL_BRIDGE_AUTO_MAX_AGE_MS]);
      for (const row of rows.rows) {
        // The result shows in the bridge status detail (`proof=<result>`). Only an error needs a report here.
        void downloadBridge.proveIdentity(row.message_id).catch((error: unknown) => {
          try { options.audit?.failure(bridgeDiagnosticFailure('attachment', 'execute', error), { background: true }); } catch { /* Diagnostics never change monitoring. */ }
        });
      }
    } catch (error) {
      // A proof error must not change monitoring. The next message of the Primary Admin tries again.
      try { options.audit?.failure(diagnosticFailure('attachment', 'read', error), { background: true }); } catch { /* Diagnostics never change monitoring. */ }
    }
  };

  return { queueNewExternalAttachments, collectNewExternalAttachmentsLocally, sweepRecoveredExternalAttachments, queueBridgeIdentityProof,
    dispose: () => localCollectRetry.dispose() };
}
