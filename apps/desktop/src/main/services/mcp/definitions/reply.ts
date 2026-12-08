import { REPLY_ITEM_SKIP_TOOL_NAME, REPLY_ITEM_TOOL_NAME, REPLY_PLAN_TOOL_NAME } from '@line-agent/contracts';

/** Offered only to a LINE job in a direct chat that is not a free-mode job (the gate is in McpTokenRepository). */
export const REPLY_PLAN_TOOL_DEFINITION = {
  name: REPLY_PLAN_TOOL_NAME,
  description:
    'Lists the points that your reply must answer. Call it before you answer when the message has more than one point or the reply needs tools. ' +
    'Each point has at most 80 characters, at most 8 points. A new call replaces the open points; answered and skipped points stay. ' +
    'A point is a string, or an object with `text` and `dependsOn` (the 1-based positions of earlier points in the same list that must be answered first). ' +
    'It returns each point with `itemId`, `seq` and `status`.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      items: {
        type: 'array', minItems: 1, maxItems: 8,
        items: {
          anyOf: [
            { type: 'string', minLength: 1, maxLength: 80 },
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                text: { type: 'string', minLength: 1, maxLength: 80 },
                dependsOn: { type: 'array', maxItems: 8, items: { type: 'integer', minimum: 1, maximum: 8 } },
              },
              required: ['text'],
            },
          ],
        },
      },
    },
    required: ['items'],
  },
  _meta: { 'anthropic/alwaysLoad': true },
} as const;
export const REPLY_ITEM_TOOL_DEFINITION = {
  name: REPLY_ITEM_TOOL_NAME,
  description:
    'Sends the answer of one point at once to the chat as its own message. Call it as soon as the answer is ready. `text` is at most 1000 characters. ' +
    'It returns `{"sent":true}` after LINE confirmed the send, or an error code: job_not_running, item_not_found, item_not_open, send_failed, dropped (a newer plan replaced this reply: the text was not sent).',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      itemId: { type: 'string' },
      text: { type: 'string', minLength: 1, maxLength: 1000 },
      initiated: { type: 'boolean', description: 'Set true when this part adds a related topic that the person did not ask for.' },
      replyTo: { type: 'string', description: 'The id shown as [#id] before a message of this Turn. The answer then quotes that message. Without it the answer follows the current message.' },
    },
    required: ['itemId', 'text'],
  },
  _meta: { 'anthropic/alwaysLoad': true },
} as const;
export const REPLY_ITEM_SKIP_TOOL_DEFINITION = {
  name: REPLY_ITEM_SKIP_TOOL_NAME,
  description: 'Marks one point as not answered, with the reason. Use it for a point that needs no answer. `reason` is at most 200 characters.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { itemId: { type: 'string' }, reason: { type: 'string', minLength: 1, maxLength: 200 } },
    required: ['itemId', 'reason'],
  },
  _meta: { 'anthropic/alwaysLoad': true },
} as const;
export const REPLY_PLAN_TOOL_DEFINITIONS = [REPLY_PLAN_TOOL_DEFINITION, REPLY_ITEM_TOOL_DEFINITION, REPLY_ITEM_SKIP_TOOL_DEFINITION] as const;
