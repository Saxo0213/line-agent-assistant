import type { MessageRepository } from '@line-agent/database';
import type { OperationalAudit } from '../../services/operational-audit.js';
import type { AuditEventsReadResult } from '../../services/operational-audit-runtime.js';
import { createSingleFlightRead } from '../../services/system-read-flight.js';

/** The part of the facade options that the system snapshot reads. The caller reads `audit` at call time. */
type SystemSnapshotOptions = {
  audit?: OperationalAudit & { listEvents?: (limit?: number, onUpdate?: (result: AuditEventsReadResult) => void, since?: string) => Promise<AuditEventsReadResult>; waitForReadDrain?: () => Promise<void> };
};

export interface SystemSnapshotDeps {
  messages: Pick<MessageRepository, 'listAttachmentActivity' | 'listTerminalAttachmentErrors' | 'waitForReadDrain'>;
  options: SystemSnapshotOptions;
  /** Late-bound: the setting changes at run time. */
  attachmentAutoAttemptLimit: () => number;
}

type ReadState<T> = { available: boolean; partial: boolean; value: T };
type SystemSnapshotState = {
  audit: ReadState<AuditEventsReadResult['events']>;
  attachments: ReadState<Awaited<ReturnType<MessageRepository['listAttachmentActivity']>>>;
  terminalAttachments: ReadState<Awaited<ReturnType<MessageRepository['listTerminalAttachmentErrors']>>>;
};

/** Returns the single-flight read of the audit events and the attachment activity. */
export function createSystemSnapshot(deps: SystemSnapshotDeps): () => Promise<SystemSnapshotState> {
  const { messages, options } = deps;
  return createSingleFlightRead<SystemSnapshotState>({
    createState: () => ({
      audit: { available: false, partial: true, value: [] },
      attachments: { available: false, partial: false, value: [] },
      terminalAttachments: { available: false, partial: false, value: [] },
    }),
    timeoutMs: 5000,
    start: async (state) => {
      const updateAudit = (result: AuditEventsReadResult) => {
        state.audit = { available: result.available, partial: result.partial, value: result.events };
      };
      const auditRead = options.audit?.listEvents
        ? options.audit.listEvents(500, updateAudit).then(updateAudit, () => updateAudit({ events: [], available: false, partial: true }))
        : Promise.resolve(updateAudit({ events: [], available: false, partial: true }));
      const attachmentRead = messages.listAttachmentActivity(100).then((value) => {
        state.attachments = { available: true, partial: false, value };
      }, () => { state.attachments = { available: false, partial: false, value: [] }; });
      const terminalRead = messages.listTerminalAttachmentErrors(100, deps.attachmentAutoAttemptLimit()).then((value) => {
        state.terminalAttachments = { available: true, partial: false, value };
      }, () => { state.terminalAttachments = { available: false, partial: false, value: [] }; });
      await Promise.all([auditRead, attachmentRead, terminalRead]);
    },
    drain: async () => {
      await Promise.all([messages.waitForReadDrain(), options.audit?.waitForReadDrain?.()]);
    },
  });
}
