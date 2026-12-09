import {
  READ_MESSAGE_ATTACHMENT_TOOL_NAME,
  McpReadMessageAttachmentInputSchema,
  type McpReadMessageAttachmentOutput,
} from '@line-agent/contracts';
import { McpDomainError } from '@line-agent/database';
import { readMessageAttachmentForJob } from '../../mcp-attachment-read.js';
import { formatValidationIssues } from './shared.js';
import type { InternalToolHandler, JobContext, McpToolDeps } from './types.js';

/**
 * read_message_attachment: the job may read the attachment only when the owning message is visible to it through the same
 * rules as query_target_messages (permission, accounts, conversation scope). An unknown id and a hidden id give the same error.
 * The file copy runs after the authorization transaction commits.
 */
export async function callReadMessageAttachment(
  deps: McpToolDeps,
  rawArguments: Record<string, unknown>,
  context: JobContext,
  signal: AbortSignal,
): Promise<McpReadMessageAttachmentOutput> {
  const access = deps.options.attachments;
  if (!access) throw new McpDomainError('SCOPE_DENIED', 'Attachment reading is unavailable.');
  const messages = deps.options.messages;
  const authorized = await deps.track(() => deps.options.tokens.executeForInternalAgent({
    context, toolName: READ_MESSAGE_ATTACHMENT_TOOL_NAME, signal,
    execute: async ({ client, authorizedAccountIds, conversationScope, extraConversationScopes }) => {
      const parsed = McpReadMessageAttachmentInputSchema.safeParse(rawArguments);
      if (!parsed.success) throw new McpDomainError('INVALID_INPUT', formatValidationIssues(parsed.error));
      const found = await messages.getReadableMessageAttachment({
        attachmentId: parsed.data.attachmentId, accountIds: authorizedAccountIds,
        ...(conversationScope ? { conversationScope } : {}),
        ...(extraConversationScopes && extraConversationScopes.length > 0 ? { extraConversationScopes } : {}),
      }, client);
      if (!found) throw new McpDomainError('SCOPE_DENIED', 'The requested attachment is unavailable.');
      return { data: { attachmentId: found.attachmentId, displayName: found.name }, resultCount: 1 };
    },
  }), signal);
  return readMessageAttachmentForJob(
    { getAttachment: (attachmentId) => messages.getAttachment(attachmentId), recoverFromLocalDownloads: (attachmentId) => access.recoverFromLocalDownloads(attachmentId),
      resolveReadyPath: (attachmentId) => access.resolveReadyPath(attachmentId),
      ...(access.settleMissingReady ? { settleMissingReady: (attachmentId: string) => access.settleMissingReady!(attachmentId) } : {}),
      ...(access.downloadById ? { downloadById: (attachmentId: string, downloadSignal?: AbortSignal) => access.downloadById!(attachmentId, downloadSignal) } : {}),
      ...(access.registerDownloadWait ? { registerDownloadWait: (jobId: string, attachmentId: string) => access.registerDownloadWait!(jobId, attachmentId) } : {}) },
    { attachmentId: authorized.attachmentId, displayName: authorized.displayName, jobId: context.jobId, fileAccess: deps.options.jobFileAccess?.(context.jobId) ?? null }, signal);
}

export const readMessageAttachmentHandler: InternalToolHandler = {
  names: [READ_MESSAGE_ATTACHMENT_TOOL_NAME],
  finalCheck: (name) => name === READ_MESSAGE_ATTACHMENT_TOOL_NAME,
  call: (deps, { rawArgs, context, signal }) => callReadMessageAttachment(deps, rawArgs, context, signal),
  respond: (_name, output) => {
    const attachment = output as McpReadMessageAttachmentOutput;
    return {
      content: [{ type: 'text', text: JSON.stringify(attachment) }],
      structuredContent: attachment,
      isError: false,
    };
  },
};
