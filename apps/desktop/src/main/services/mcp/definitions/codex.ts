import { CODEX_ASSIST_TOOL_NAME } from '@line-agent/contracts';

/** Internal-only codex_assist: offered to the desktop operator, the Primary Admin and a task run (the principal gate is in McpTokenRepository). */
export const CODEX_ASSIST_TOOL_DEFINITION = {
  name: CODEX_ASSIST_TOOL_NAME,
  description: 'Gives a piece of work to the Codex CLI when your own tools cannot do it (for example: make an image, convert or edit a file, run a calculation). '
    + 'Codex works in a new folder in the Agent workspace and can use its shell and image generation there. '
    + '`workspaceFiles` are files of the Agent workspace that Codex gets as inputs. '
    + 'The result has the Codex summary (`text`), the folder, and the result files (paths in the Agent workspace). '
    + 'To send a result file to LINE: use `send_to_target` with a file item. One request runs at a time and can take some minutes.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['request'],
    properties: {
      request: { type: 'string', minLength: 1, maxLength: 8_000, description: 'The work for Codex, with all the facts that Codex needs.' },
      workspaceFiles: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 1024 },
        description: 'Paths of files in the Agent workspace (a relative path starts at the workspace). Each file is at most 50 MB.' },
      timeoutMinutes: { type: 'integer', minimum: 1, maximum: 30, description: 'The most minutes that Codex can work. The default is 10.' },
    },
  },
} as const;
