import { DELETE_FILES_TOOL_NAME } from '@line-agent/contracts';

/** Internal-only delete_files: offered only to a job that has at least one writable folder. */
export const DELETE_FILES_TOOL_DEFINITION = {
  name: DELETE_FILES_TOOL_NAME,
  description: 'Moves files to the Recycle Bin. Give 1 to 20 absolute file paths. '
    + 'Each file must be in a folder that this job can write: a writable project folder, or the folder of this chat. '
    + 'This tool deletes files only, not folders. '
    + 'It does not delete the rule files of the chat folder: AGENTS.md, CLAUDE.md, rules/, .claude/ and .codex/ (status protected). '
    + 'The result gives one status for each path: deleted, outside_writable, protected, not_found, not_file or failed.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['paths'],
    properties: {
      paths: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 1024 },
        description: 'Absolute paths of the files to delete.' },
    },
  },
} as const;
