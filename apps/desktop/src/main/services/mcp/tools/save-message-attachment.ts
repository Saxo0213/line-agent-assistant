import {
  MCP_TOOL_PERMISSIONS,
  SAVE_MESSAGE_ATTACHMENT_TOOL_NAME,
  SaveMessageAttachmentToolInputSchema,
  type SaveAttachmentResult,
  type SaveMessageAttachmentOutput,
} from '@line-agent/contracts';
import { ATTACHMENT_STORED_STATUS, McpDomainError } from '@line-agent/database';
import { saveAttachmentToFolder } from '../../agent-save-attachment.js';
import type { WritableFolder } from '../../agent-delete-files.js';
import type { McpServiceOptions } from '../options.js';
import type { InternalStagedToolHandler } from './types.js';

interface SaveAttachmentResources {
  access: NonNullable<McpServiceOptions['saveAttachments']>;
  parsed: ReturnType<typeof SaveMessageAttachmentToolInputSchema.safeParse>;
}

/** What the short transaction decided. `early` is a final result: nothing is copied. */
type SaveAttachmentStaged = {
  principalId: string;
  attachmentId: string;
  path: string;
  writableFolders: WritableFolder[];
  early: SaveAttachmentResult | null;
  stored: { sizeBytes: number; sha256: string | null };
};

/**
 * save_message_attachment. Audit before effect, like delete_files (authorize in the short transaction, run after the commit):
 * 1. The short transaction checks the principal and the permission to read the messages of the chat, resolves the writable folders again
 *    (the arguments of the model are never trusted), and finds the attachment inside the chat of the job row. An attachment that is not in
 *    this chat, or that the job may not read, gives `not_found`. An attachment that is not stored yet gives `not_ready`.
 *    One audit row is committed. A job without a writable folder gets PERMISSION_DENIED.
 * 2. After the commit, the file is copied outside the transaction (no overwrite, size and SHA-256 checked).
 * 3. A second audit row (best effort) holds the number of saved files. A row holds no path and no file content.
 */
export const saveMessageAttachmentHandler: InternalStagedToolHandler<SaveAttachmentResources, SaveAttachmentStaged> = {
  kind: 'staged',
  names: [SAVE_MESSAGE_ATTACHMENT_TOOL_NAME],
  finalCheck: () => false,
  prepare: (deps, { rawArgs }) => {
    const access = deps.options.saveAttachments;
    if (!access) throw new McpDomainError('SCOPE_DENIED', 'The file tools are unavailable.');
    return { ok: true, resources: { access, parsed: SaveMessageAttachmentToolInputSchema.safeParse(rawArgs) } };
  },
  stageInput: () => ({ toolName: SAVE_MESSAGE_ATTACHMENT_TOOL_NAME }),
  stage: async (deps, { context }, { access, parsed }, { client, principalId, ownChat, permissions }) => {
    if (!parsed.success) throw new McpDomainError('INVALID_INPUT', parsed.error.issues[0]?.message ?? 'Invalid arguments.');
    // The chat and the permissions come from the job row (the repository), never from the arguments.
    if (!ownChat || !permissions) throw new McpDomainError('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
    // Reading an attachment of the chat needs the same permission as reading its messages.
    if (!MCP_TOOL_PERMISSIONS.query_target_messages.some((permission) => permissions[permission] === 'ALLOW')) {
      throw new McpDomainError('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
    }
    const writableFolders = await access.writableFolders(context.jobId).catch(() => []);
    if (writableFolders.length === 0) throw new McpDomainError('PERMISSION_DENIED', 'This Agent job has no writable folder.');
    const { attachmentId, path } = parsed.data;
    const base = { principalId, attachmentId, path, writableFolders };
    const none = { sizeBytes: 0, sha256: null };
    // The attachment must be in the chat of the job and readable by the job (the same scope rules as read_message_attachment).
    const readable = await deps.options.messages.getReadableMessageAttachment(
      { attachmentId, accountIds: [ownChat.accountId], conversationScope: ownChat }, client);
    const row = readable ? await deps.options.messages.getSendAttachment(attachmentId, client) : null;
    if (!readable || !row || row.masked) return { data: { ...base, early: 'not_found', stored: none }, resultCount: 1 };
    // The same "ready" condition as an `attachment` item of send_to_target.
    if (row.status !== ATTACHMENT_STORED_STATUS || !row.relativePath || row.sizeBytes === null) {
      return { data: { ...base, early: 'not_ready', stored: none }, resultCount: 1 };
    }
    return { data: { ...base, early: null, stored: { sizeBytes: row.sizeBytes, sha256: row.sha256 } }, resultCount: 1 };
  },
  run: async (deps, { capability, signal }, { access }, authorized): Promise<SaveMessageAttachmentOutput> => {
    let result: SaveAttachmentResult;
    if (authorized.early) result = authorized.early;
    else {
      const source = await access.resolveReadyPath(authorized.attachmentId).catch(() => null);
      result = source === null ? 'not_ready'
        : await saveAttachmentToFolder({ source, expectedSize: authorized.stored.sizeBytes, expectedSha256: authorized.stored.sha256,
          path: authorized.path, writableFolders: authorized.writableFolders, shouldStop: () => signal.aborted || !deps.isLive(capability) });
    }
    await deps.options.tokens.recordAudit({
      tokenId: null, principalId: authorized.principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: SAVE_MESSAGE_ATTACHMENT_TOOL_NAME,
      accountScopes: [], grantVersion: null, disposition: 'ALLOWED', resultCount: result === 'saved' ? 1 : 0,
    }).catch(() => undefined);
    return { toolName: SAVE_MESSAGE_ATTACHMENT_TOOL_NAME, attachmentId: authorized.attachmentId, path: authorized.path, result };
  },
  respond: (_name, output) => {
    const saved = output as SaveMessageAttachmentOutput;
    return { content: [{ type: 'text', text: JSON.stringify(saved) }], structuredContent: saved as unknown as Record<string, unknown>, isError: false };
  },
};
