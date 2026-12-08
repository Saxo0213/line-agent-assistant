import { LIST_WORKERS_TOOL_NAME, START_WORKER_TOOL_NAME, STOP_WORKER_TOOL_NAME } from '@line-agent/contracts';

/** Offered only to a Codex main Agent job of a LINE direct chat (the gate is in McpTokenRepository). A worker job has none of them. */
export const START_WORKER_TOOL_DEFINITION = {
  name: START_WORKER_TOOL_NAME,
  description:
    'Starts one worker that does long work in the background: running commands, searching files, running external programs. ' +
    '`title` is a short name, at most 80 characters. `task` is the complete instruction, at most 4000 characters; the worker knows nothing else about this chat. ' +
    'It returns `{"workerId":"..."}` at once. The result of the worker comes to you in a new turn. ' +
    'The error code `worker_limit` means that this chat has 3 open workers already (queued or running). The start then fails: it does not wait for a free slot.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      title: { type: 'string', minLength: 1, maxLength: 80 },
      task: { type: 'string', minLength: 1, maxLength: 4000 },
    },
    required: ['title', 'task'],
  },
  _meta: { 'anthropic/alwaysLoad': true },
} as const;
export const LIST_WORKERS_TOOL_DEFINITION = {
  name: LIST_WORKERS_TOOL_NAME,
  description: 'Lists the workers of this chat, newest first. Each worker has `workerId`, `title`, `status` (queued, running, completed, failed, cancelled, interrupted) and its times.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  _meta: { 'anthropic/alwaysLoad': true },
} as const;
export const STOP_WORKER_TOOL_DEFINITION = {
  name: STOP_WORKER_TOOL_NAME,
  description: 'Stops one worker of this chat. It returns `{"workerId":"...","status":"cancelled"}`, or the status that the worker has already. The error code `not_found` means that this chat has no such worker.',
  inputSchema: { type: 'object', additionalProperties: false, properties: { workerId: { type: 'string' } }, required: ['workerId'] },
  _meta: { 'anthropic/alwaysLoad': true },
} as const;
export const WORKER_TOOL_DEFINITIONS = [START_WORKER_TOOL_DEFINITION, LIST_WORKERS_TOOL_DEFINITION, STOP_WORKER_TOOL_DEFINITION] as const;
