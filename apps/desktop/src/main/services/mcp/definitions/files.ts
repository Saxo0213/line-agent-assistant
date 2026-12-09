import { DELETE_FILES_TOOL_NAME, SAVE_MESSAGE_ATTACHMENT_TOOL_NAME } from '@line-agent/contracts';

/** Internal-only save_message_attachment: offered only to a job that has at least one writable folder (the same gate as delete_files). */
export const SAVE_MESSAGE_ATTACHMENT_TOOL_DEFINITION = {
  name: SAVE_MESSAGE_ATTACHMENT_TOOL_NAME,
  description: 'Saves one stored attachment of this chat into a folder that this job can write: a writable project folder, or the folder of this chat. '
    + 'Give the `attachmentId` of the attachment and the absolute `path` of the new file. `path` includes the file name, so the file can get a new name. '
    + 'The parent folder of `path` must exist. The tool never overwrites a file: when the file exists, the status is exists. '
    + 'It does not write the rule files of the chat folder: AGENTS.md, CLAUDE.md, rules/, .claude/ and .codex/ (status protected). '
    + 'The tool compares the size and the SHA-256 of the new file with the attachment. '
    + 'The result gives one status: saved, outside_writable, protected, exists, not_found, not_ready or failed.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['attachmentId', 'path'],
    properties: {
      attachmentId: { type: 'string', minLength: 1, maxLength: 64, description: 'The attachment id from the message results.' },
      path: { type: 'string', minLength: 1, maxLength: 1024, description: 'Absolute path of the new file, with the file name.' },
    },
  },
} as const;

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
