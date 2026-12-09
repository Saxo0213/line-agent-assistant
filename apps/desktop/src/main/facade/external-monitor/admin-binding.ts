import type { AccountRepository, AdminRepository } from '@line-agent/database';
import type { IpcEvent, IpcResult, LineServerErrorCode } from '@line-agent/contracts';
import { diagnosticFailure } from '@line-agent/contracts';
import type { OperationalAudit } from '../../services/operational-audit.js';
import type { TrackedOperationContext } from '../../tracked-operation.js';

const MACHINE_CODE_PATTERN = /^[a-z][a-z0-9_]*(:[a-z][a-z0-9_]*)*$/;

type OfficialIdentityRead =
  | { status: 'supported'; mid: string; displayName: string | null; picturePath?: string | null; candidateCount: number }
  | { status: 'unsupported'; errorCode: string };

export interface ExternalAdminBindingDeps {
  options: { audit?: OperationalAudit; publish?: (event: IpcEvent) => void };
  runtime: { isClosing(): boolean };
  accounts: AccountRepository;
  admins: AdminRepository;
  supervisor: { runLifecycle<T>(operation: () => Promise<T>): Promise<T> };
  failure: (requestId: string, code: string, message: string, retryable?: boolean, serverErrorCode?: LineServerErrorCode) => IpcResult;
  track: <T>(work: () => Promise<T>, context: TrackedOperationContext) => Promise<T>;
  ensureOfficialSnapshotImporter: () => Promise<{
    readOfficialIdentity?(input: { signal: AbortSignal; onPhase?(phase: 'locating' | 'reading_identity'): void }): Promise<OfficialIdentityRead>;
  } | undefined>;
  beginExternalImport: (requestId: string, accountId: string) => Promise<IpcResult>;
  /** Late-bound: the owner of the running external import changes while the facade runs. */
  externalImportOwner: () => unknown;
  /** Late-bound: the importer failure text changes when the importer is created again. */
  officialImporterFailure: () => string | undefined;
  /** Late-bound: the snapshot publisher is created after the facade starts. */
  publishSnapshot: () => Promise<unknown>;
}

export interface ExternalAdminBinding {
  previewExternalAdminBinding(requestId: string): Promise<IpcResult>;
  startExternalMonitorAsAdmin(requestId: string, mid: string, importHistory?: boolean): Promise<IpcResult>;
  /** Aborts the running official identity read. It has no effect when no read runs. */
  abortIdentityRead(): void;
}

/** Owns the admin binding of the External Monitor and the abort state of the official identity read. */
export function createExternalAdminBinding(deps: ExternalAdminBindingDeps): ExternalAdminBinding {
  const { options, runtime, accounts, admins, supervisor, failure, track, ensureOfficialSnapshotImporter, beginExternalImport } = deps;
  let identityReadAbort: AbortController | null = null;

  const maskMid = (mid: string) => `${mid.slice(0, 5)}…${mid.slice(-4)}`;

  /**
   * Shared by the admin-binding preview and confirm: checks the preconditions and takes a fresh, read-only
   * identity reading of the account the official LINE is currently logged in to (active database only).
   */
  async function readBindableOfficialIdentity(requestId: string): Promise<
    { identity: { mid: string; displayName: string | null; picturePath?: string | null }; candidateCount: number } | IpcResult> {
    if (runtime.isClosing())return failure(requestId, 'SERVICE_CLOSING', 'Service is closing.');
    // The admin is unset when no Agent binding and no Primary Admin slot identity exist; an Agent account is optional.
    const authenticated = await accounts.listAuthenticatedAccounts();
    const agent = authenticated.find((item) => item.productRole === 'AGENT');
    const adminRow = authenticated.find((item) => item.productRole === 'PRIMARY_ADMIN');
    // An administrator made by pairing may start monitoring on its own row, when that row is not monitoring and the
    // official LINE account is the same person. Every other existing administrator state stays "already bound".
    let expectedAdminMid: string | null = null;
    if ((agent && await admins.hasPrimary(agent.accountId)) || adminRow) {
      const capability = adminRow ? await accounts.resolveCapabilities(adminRow.accountId) : null;
      if (!agent || !await admins.hasPrimary(agent.accountId) || !adminRow?.ownMid || !capability
        || capability.connectionMode !== 'OFFLINE' || capability.selectedSourceId !== null) {
        return failure(requestId, 'PRIMARY_ADMIN_ALREADY_BOUND', '已經設定主要管理者。');
      }
      expectedAdminMid = adminRow.ownMid;
    }
    if (deps.externalImportOwner() || identityReadAbort) return failure(requestId, 'EXTERNAL_IMPORT_BUSY', 'LINE 讀取正在進行中，請稍後再試。', true);
    const readerImporter = await ensureOfficialSnapshotImporter();
    const readIdentity = readerImporter?.readOfficialIdentity?.bind(readerImporter);
    if (!readIdentity) return failure(requestId, 'OFFICIAL_IDENTITY_UNAVAILABLE', deps.officialImporterFailure() ?? 'reader_missing');
    const abort = new AbortController();
    identityReadAbort = abort;
    try {
      const read = await track(() => readIdentity({ signal: abort.signal,
        onPhase: (phase) => { options.publish?.({ type: 'externalAdminBindingProgress', phase }); } }),
      { operation: 'native_reader', identity: { requestId }, reportFailure: false });
      if (read.status !== 'supported') {
        const code = typeof read.errorCode === 'string' && read.errorCode.length <= 120 && MACHINE_CODE_PATTERN.test(read.errorCode) ? read.errorCode : 'reader_unsupported';
        console.warn('[external-admin-binding] official identity read unsupported:', code);
        return failure(requestId, 'OFFICIAL_IDENTITY_UNAVAILABLE', code, true);
      }
      if (!/^u[0-9a-f]{32}$/.test(read.mid)) return failure(requestId, 'OFFICIAL_IDENTITY_UNAVAILABLE', 'identity_invalid');
      if (expectedAdminMid !== null && read.mid !== expectedAdminMid) {
        return failure(requestId, 'ADMIN_IDENTITY_MISMATCH', '目前登入的 LINE 帳號與主要管理者不是同一人。');
      }
      return { identity: { mid: read.mid, displayName: read.displayName, ...(read.picturePath === undefined ? {} : { picturePath: read.picturePath }) }, candidateCount: read.candidateCount };
    } catch (error) {
      // Never log the MID; the reader error is a finite code.
      options.audit?.failure(diagnosticFailure('native_reader', 'read', error), { requestId });
      // Only a finite machine code (bare, or `prefix:<code>`) reaches the renderer; any other text becomes `reader_failed`.
      const raw = error instanceof Error ? error.message : '';
      const last = raw.slice(raw.lastIndexOf(':') + 1);
      const code = raw.length <= 120 && MACHINE_CODE_PATTERN.test(raw) && last.length > 0 ? last : 'reader_failed';
      return failure(requestId, 'OFFICIAL_IDENTITY_UNAVAILABLE', code, true);
    } finally {
      if (identityReadAbort === abort) identityReadAbort = null;
    }
  }

  async function previewExternalAdminBinding(requestId: string): Promise<IpcResult> {
    const read = await readBindableOfficialIdentity(requestId);
    if ('type' in read) return read;
    return { type: 'previewExternalAdminBinding', requestId, ok: true, identity: read.identity,
      otherCandidates: Math.max(0, read.candidateCount - 1) };
  }

  async function startExternalMonitorAsAdmin(requestId: string, mid: string, importHistory = true): Promise<IpcResult> {
    // The renderer's MID is only a confirmation token: the authority is the fresh native read.
    const read = await readBindableOfficialIdentity(requestId);
    if ('type' in read) return read;
    if (read.identity.mid !== mid) return failure(requestId, 'OFFICIAL_IDENTITY_CHANGED', 'LINE 目前登入的帳號已變更，請重新操作。');
    if (runtime.isClosing())return failure(requestId, 'SERVICE_CLOSING', 'Service is closing.');
    const bound = await supervisor.runLifecycle(() => accounts.bindPrimaryAdminFromExternalMonitor({
      mid, displayName: read.identity.displayName, ...(read.identity.picturePath === undefined ? {} : { picturePath: read.identity.picturePath }), correlationId: requestId,
    }));
    if (!bound.ok) {
      const message = bound.code === 'AGENT_ACCOUNT_REQUIRED' ? '請先登入 Agent 帳號。'
        : bound.code === 'PRIMARY_ADMIN_ALREADY_BOUND' ? '已經設定主要管理者。'
          : bound.code === 'ADMIN_IDENTITY_MISMATCH' ? '目前登入的 LINE 帳號與主要管理者不是同一人。'
          : 'LINE 目前的帳號無法成為主要管理者（與 Agent 帳號相同，或管理者帳號位已被其他帳號佔用）。';
      return failure(requestId, bound.code, message);
    }
    console.info(`[external-admin-binding] primary admin bound from official LINE ${maskMid(mid)}`);
    await deps.publishSnapshot().catch(() => undefined);
    // "Bind only": the admin stays bound and unmonitored. The user starts the first import later with the start control.
    if (!importHistory) {
      return { type: 'startExternalMonitorAsAdmin', requestId, ok: true, bound: true, started: false, importSkipped: true, message: null };
    }
    // The admin is confirmed by the user and now bound; a failed start leaves the card to retry.
    const started = await beginExternalImport(requestId, bound.accountId);
    return { type: 'startExternalMonitorAsAdmin', requestId, ok: true, bound: true, started: started.ok, importSkipped: false,
      message: started.ok ? null : started.message };
  }

  const abortIdentityRead = (): void => { identityReadAbort?.abort(); };

  return { previewExternalAdminBinding, startExternalMonitorAsAdmin, abortIdentityRead };
}
