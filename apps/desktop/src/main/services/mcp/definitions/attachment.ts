import { READ_MESSAGE_ATTACHMENT_TOOL_NAME } from '@line-agent/contracts';

/**
 * Internal-only (never in MCP_TOOL_DEFINITIONS, so never on the external endpoint or in a token scope). It is offered to every
 * Agent job that may call query_target_messages, and tools/call re-checks the same permission and message visibility.
 */
export const READ_MESSAGE_ATTACHMENT_TOOL_DEFINITION = {
  name: READ_MESSAGE_ATTACHMENT_TOOL_NAME,
  description:
    'Gives a local copy of one message attachment (image, video, audio or file). When the user asks about a file or an attachment: find the message with a message query to get the `attachmentId`. The result has `available`, `absolutePath`, `relativePath` and `reason`. When `available` is true: open `absolutePath` with your file reading tools. When `available` is false: ask the user to send the file again. `reason` gives the cause.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { attachmentId: { type: 'string', minLength: 1, maxLength: 128, description: '`attachmentId` of an attachment in a message record.' } },
    required: ['attachmentId'],
  },
} as const;
