import { DELETE_FILES_TOOL_NAME, DeleteFilesToolInputSchema, type DeleteFilesOutput } from '@line-agent/contracts';
import { McpDomainError } from '@line-agent/database';
import { deleteFilesInFolders, type WritableFolder } from '../../agent-delete-files.js';
import type { McpServiceOptions } from '../options.js';
import type { InternalStagedToolHandler } from './types.js';

interface DeleteFilesResources {
  access: NonNullable<McpServiceOptions['deleteFiles']>;
  parsed: ReturnType<typeof DeleteFilesToolInputSchema.safeParse>;
}

type DeleteFilesStaged = { principalId: string; writableFolders: WritableFolder[]; paths: string[] };

/**
 * delete_files. Audit before effect, like send_to_target (authorize in the short transaction, run after the commit):
 * 1. The short transaction checks the principal, resolves the writable folders again (the paths of the model are never trusted),
 *    and commits one audit row with the number of requested paths. A job without a writable folder gets PERMISSION_DENIED.
 * 2. After the commit, the files go to the Recycle Bin outside the transaction. A cancelled call or a released job starts no
 *    further deletion.
 * 3. A second audit row (best effort) holds the number of deleted files. A row holds no path and no file content.
 */
export const deleteFilesHandler: InternalStagedToolHandler<DeleteFilesResources, DeleteFilesStaged> = {
  kind: 'staged',
  names: [DELETE_FILES_TOOL_NAME],
  finalCheck: () => false,
  prepare: (deps, { rawArgs }) => {
    const access = deps.options.deleteFiles;
    if (!access) throw new McpDomainError('SCOPE_DENIED', 'The file tools are unavailable.');
    return { ok: true, resources: { access, parsed: DeleteFilesToolInputSchema.safeParse(rawArgs) } };
  },
  stageInput: () => ({ toolName: DELETE_FILES_TOOL_NAME }),
  stage: async (_deps, { context }, { access, parsed }, { principalId }) => {
    if (!parsed.success) throw new McpDomainError('INVALID_INPUT', parsed.error.issues[0]?.message ?? 'Invalid arguments.');
    const writableFolders = await access.writableFolders(context.jobId).catch(() => []);
    if (writableFolders.length === 0) throw new McpDomainError('PERMISSION_DENIED', 'This Agent job has no writable folder.');
    return { data: { principalId, writableFolders, paths: parsed.data.paths }, resultCount: parsed.data.paths.length };
  },
  run: async (deps, { capability, signal }, { access }, authorized) => {
    const output = await deleteFilesInFolders({ paths: authorized.paths, writableFolders: authorized.writableFolders, trash: access.trash,
      shouldStop: () => signal.aborted || !deps.isLive(capability) });
    await deps.options.tokens.recordAudit({
      tokenId: null, principalId: authorized.principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: DELETE_FILES_TOOL_NAME,
      accountScopes: [], grantVersion: null, disposition: 'ALLOWED', resultCount: output.counts.deleted,
    }).catch(() => undefined);
    return output;
  },
  respond: (_name, output) => {
    const deleted = output as DeleteFilesOutput;
    return { content: [{ type: 'text', text: JSON.stringify(deleted) }], structuredContent: deleted as unknown as Record<string, unknown>, isError: false };
  },
};
