import { READ_MESSAGE_ATTACHMENT_TOOL_NAME } from '@line-agent/contracts';
import { McpDomainError } from '@line-agent/database';
import { readMessageAttachmentForJob } from '../../mcp-attachment-read.js';
import type { ExternalSessionService } from '../../external-session-service.js';
import type { McpServiceOptions } from '../options.js';
import type { ExternalToolHandler } from './types.js';

/** The jobId of the copy folder of an external read_message_attachment (a fixed folder, so a file is reused). */
const EXTERNAL_ATTACHMENT_FOLDER_ID = 'e57e0000-0000-4000-8000-000000000001';

type AuthorizedAttachment = Awaited<ReturnType<ExternalSessionService['authorizeAttachment']>>;

interface AttachmentResources {
  sessions: NonNullable<McpServiceOptions['externalSessions']>;
  access: NonNullable<McpServiceOptions['attachments']>;
  workspaceOf: NonNullable<McpServiceOptions['externalAttachmentWorkspace']>;
  messages: McpServiceOptions['messages'];
}

/** read_message_attachment on the external endpoint: only an attachment that a reply of a session lists. */
export const externalReadMessageAttachmentHandler: ExternalToolHandler<AttachmentResources, AuthorizedAttachment> = {
  names: [READ_MESSAGE_ATTACHMENT_TOOL_NAME],
  prepare(deps) {
    const sessions = deps.options.externalSessions;
    const access = deps.options.attachments;
    const workspaceOf = deps.options.externalAttachmentWorkspace;
    if (!sessions || !access || !workspaceOf) throw new McpDomainError('SCOPE_DENIED', 'Attachment reading is unavailable.');
    const messages = deps.options.messages;
    return { sessions, access, workspaceOf, messages };
  },
  stageOptions: () => ({}),
  async stage(_deps, ctx, { sessions }, { client, authorizedAccountIds }) {
    return { data: await sessions.authorizeAttachment(client, { rawInput: ctx.rawArgs, accountScope: authorizedAccountIds }), resultCount: 1 };
  },
  async run(_deps, ctx, { access, workspaceOf, messages }, authorized) {
    ctx.releaseRequestSlot();
    const workspacePath = await workspaceOf().catch(() => null);
    const output = await readMessageAttachmentForJob(
      { getAttachment: (attachmentId) => messages.getAttachment(attachmentId), recoverFromLocalDownloads: (attachmentId) => access.recoverFromLocalDownloads(attachmentId),
        resolveReadyPath: (attachmentId) => access.resolveReadyPath(attachmentId),
        ...(access.settleMissingReady ? { settleMissingReady: (attachmentId: string) => access.settleMissingReady!(attachmentId) } : {}) },
      { attachmentId: authorized.attachmentId, displayName: authorized.displayName, jobId: EXTERNAL_ATTACHMENT_FOLDER_ID,
        fileAccess: workspacePath ? { workspacePath, fileRead: true } : null }, ctx.signal);
    return { kind: 'result', data: output, isError: false };
  },
};
