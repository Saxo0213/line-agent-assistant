import {
  GET_CHAT_RULES_TOOL_NAME,
  GET_SUMMARY_GUIDE_TOOL_NAME,
  SET_CHAT_RULES_TOOL_NAME,
  SET_SUMMARY_GUIDE_TOOL_NAME,
} from '@line-agent/contracts';

/** Internal-only. Offered to every Agent job that may call query_target_messages; tools/call re-checks the same permission. */
export const GET_SUMMARY_GUIDE_TOOL_DEFINITION = {
  name: GET_SUMMARY_GUIDE_TOOL_NAME,
  description:
    'Returns the rules for a LINE chat summary. Give the chat when the summary is for one chat. Call it before you write a summary, a digest or the content of a period.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      accountId: { type: 'string', description: '`accountId` of the chat.' },
      chatType: { type: 'string', enum: ['direct', 'group', 'room', 'community', 'thread'] },
      chatId: { type: 'string', description: '`chatId` of the chat.' },
    },
  },
} as const;

/** Internal-only. Offered only to a job of the Primary Admin in the 1:1 chat and to an Agent room job. */
export const SET_SUMMARY_GUIDE_TOOL_DEFINITION = {
  name: SET_SUMMARY_GUIDE_TOOL_NAME,
  description:
    'Replaces the LINE chat summary rules with `text`, or restores the default rules with `reset: true`. Call `get_summary_guide` first, change only the part that the Primary Admin asks for, and send the full new text.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      text: { type: 'string', description: 'The full new text of the summary rules.' },
      reset: { type: 'boolean', description: '`true` restores the default rules. Give `text` or `reset`, not both.' },
    },
  },
} as const;

/** Internal-only. Offered only to a LINE job of the Primary Admin in a group or room. */
export const GET_CHAT_RULES_TOOL_DEFINITION = {
  name: GET_CHAT_RULES_TOOL_NAME,
  description: 'Returns the Agent rules of this chat: the base text and each rule file. Call it before `set_chat_rules`.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
} as const;

/** Internal-only. Same principal and chat as get_chat_rules. */
export const SET_CHAT_RULES_TOOL_DEFINITION = {
  name: SET_CHAT_RULES_TOOL_NAME,
  description:
    'Call it when the Primary Admin asks for a standing change in how you talk or act in this chat, for example tone, language or a fixed rule. ' +
    'Changes the Agent rules of this chat only. The rules apply from the next job. Call `get_chat_rules` first. ' +
    'Prefer `add` with a short name for a new rule; keep the other rules. Make one change per call.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['set', 'clear', 'add', 'remove'],
        description: '`add` adds or replaces one rule file. `remove` deletes one rule file. `set` replaces the base text. `clear` empties the base text.' },
      name: { type: 'string', minLength: 1, maxLength: 32, description: 'Rule file name for `add` and `remove`: 1 to 32 letters, digits, `_` or `-`.' },
      text: { type: 'string', description: 'The new text for `set` and `add`.' },
    },
    required: ['action'],
  },
} as const;
