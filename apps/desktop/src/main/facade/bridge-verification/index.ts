import type { BridgeVerificationCounts, MessageRepository } from '@line-agent/database';
import { diagnosticFailure } from '@line-agent/contracts';
import type { TrackedOperationContext } from '../../tracked-operation.js';
import type { OperationalAudit } from '../../services/operational-audit.js';
import { BRIDGE_VERIFY_RESULT_CODES, bridgeGateThreshold, isBridgeGateOpen, type BridgeKind, type BridgeVerifyResult } from '../../services/official-download-bridge/bridge-verification.js';

/** The part of the facade options that the bridge verification reads. The caller reads `audit` at call time. */
type BridgeVerificationOptions = { audit?: OperationalAudit };

export interface BridgeVerificationDeps {
  messages: Pick<MessageRepository, 'countBridgeVerification'>;
  options: BridgeVerificationOptions;
  isClosing: () => boolean;
  /** Runs background work under the facade runtime tracking. The shutdown drain waits for it. */
  track: <T>(work: () => Promise<T>, context: TrackedOperationContext) => Promise<T>;
  /** Late-bound: the snapshot publisher is created after this module. */
  publishSnapshot: () => Promise<unknown>;
}

/**
 * Owns the cache of the latest bridge verification counts of each account and the delayed refresh timers.
 * `clearCache` forgets all counts (the former administrator's counts).
 * `clearTimers` cancels the delayed refreshes; the caller registers it with the startup cleanup.
 */
export function createBridgeVerification(deps: BridgeVerificationDeps) {
  const { messages, options, isClosing } = deps;
  // Counts of the latest bridge verification result of each attachment. They come from the audit rows and are cached for the snapshot.
  const bridgeVerificationCache = new Map<string, BridgeVerificationCounts>();
  const bridgeVerificationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // A failed count keeps the safe fallback (gate closed). The error goes to the audit failure path with a safe code.
  const reportBridgeCountError = (error: unknown): void => {
    try { options.audit?.failure(diagnosticFailure('attachment', 'read', error), { background: true }); } catch { /* Diagnostics never change the snapshot. */ }
  };
  const bridgeVerificationSummary = async (accountId: string) => {
    let counts = bridgeVerificationCache.get(accountId);
    if (!counts) {
      counts = await messages.countBridgeVerification(accountId).catch((error: unknown) => { if (!isClosing())reportBridgeCountError(error); return undefined; });
      // The snapshot path is not tracked. A count that ends after shutdown starts does not write the cache.
      if (counts && !isClosing()) bridgeVerificationCache.set(accountId, counts);
    }
    const empty = { match: 0, mismatch: 0, notInStore: 0, nativeIncomplete: 0, storeIncomplete: 0 };
    const own: BridgeVerificationCounts = counts ?? { image: empty, file: empty, video: empty, audio: empty };
    const kindSummary = (kind: BridgeKind) => ({ ...own[kind], threshold: bridgeGateThreshold(kind), open: isBridgeGateOpen(kind, own) });
    return { image: kindSummary('image'), file: kindSummary('file'), video: kindSummary('video') };
  };
  const refreshBridgeVerification = async (accountId: string): Promise<void> => {
    if (isClosing())return;
    let counts: BridgeVerificationCounts;
    try { counts = await messages.countBridgeVerification(accountId); } catch (error) { if (!isClosing())reportBridgeCountError(error); return; }
    if (isClosing())return;
    bridgeVerificationCache.set(accountId, counts);
    await deps.publishSnapshot().catch(() => undefined);
  };
  // The runtime tracks each refresh, so the shutdown drain waits for a count that is in flight. The refresh reports its own errors.
  const trackedRefresh = (accountId: string): void => {
    void deps.track(() => refreshBridgeVerification(accountId),
      { operation: 'attachment', identity: { accountId, background: true }, reportFailure: false }).catch(() => undefined);
  };
  // The audit row is written by a queue. The count is read at once and again after a short delay, when the row is stored.
  const scheduleBridgeVerificationRefresh = (accountId: string): void => {
    if (isClosing())return;
    trackedRefresh(accountId);
    const previous = bridgeVerificationTimers.get(accountId);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => { bridgeVerificationTimers.delete(accountId); trackedRefresh(accountId); }, 2_500);
    timer.unref?.();
    bridgeVerificationTimers.set(accountId, timer);
  };
  const recordBridgeVerification = (record: { accountId: string; attachmentId: string; correlationId: string;
    verification: { result: BridgeVerifyResult; detail: string } }): void => {
    if (isClosing())return;
    const { result, detail } = record.verification;
    // Names only. The detail never holds a key, an id or a metadata value.
    options.audit?.observed('bridge_message_verify', { initiator: 'system', accountId: record.accountId, requestId: record.attachmentId,
      correlationId: record.correlationId, resultCode: BRIDGE_VERIFY_RESULT_CODES[result],
      diagnostic: { operation: 'attachment', stage: 'read', detail, recovery: 'none',
        category: result === 'match' || result === 'identity_match' ? 'unknown' : result === 'mismatch' ? 'invalid_response' : result === 'not_in_store' || result === 'store_incomplete' ? 'unavailable' : 'invalid_input' } });
    scheduleBridgeVerificationRefresh(record.accountId);
  };
  return {
    bridgeVerificationSummary,
    recordBridgeVerification,
    clearCache: () => bridgeVerificationCache.clear(),
    clearTimers: () => { for (const timer of bridgeVerificationTimers.values()) clearTimeout(timer); bridgeVerificationTimers.clear(); },
  };
}
