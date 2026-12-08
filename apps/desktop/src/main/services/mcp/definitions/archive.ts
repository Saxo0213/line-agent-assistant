import { ChatTypeSchema, MCP_ACTIVE_CHATS_DEFAULT_LIMIT, McpMessageKindSchema, type McpToolName } from '@line-agent/contracts';

export interface McpToolDefinition {
  name: McpToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Added to the descriptions of the two message query tools. */
const EVENT_ROW_GUIDANCE = ' An event row has `kind: "event"`. `text` of an event row is the system line, for example a join or a removal by an admin. The sender of a removal event is the admin who removed the member. The `target`, `senderId` and `senderName` filters also return the events that name the member as joiner, actor or target. `recalled: true` also marks a message that the official LINE client removed, for example after an admin removed the member. Before you say that the sender recalled a message: check the event rows near that time.';

const MESSAGE_FILTER_JSON_PROPERTIES = {
  excludeChatIds: { type: 'array', maxItems: 100, items: { type: 'string', minLength: 1, maxLength: 256 }, description: 'Skips the messages of these chats (`chatId` values, exact match).' },
  direction: { type: 'string', enum: ['inbound', 'outbound'], description: '`inbound` keeps only received messages. `outbound` keeps only messages that the account sent.' },
  kinds: { type: 'array', minItems: 1, items: { type: 'string', enum: McpMessageKindSchema.options }, description: 'Keeps only these message kinds. Give `kinds` or `excludeKinds`, not both.' },
  excludeKinds: { type: 'array', minItems: 1, items: { type: 'string', enum: McpMessageKindSchema.options }, description: 'Drops these message kinds. Give `kinds` or `excludeKinds`, not both.' },
} as const;

export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'list_targets',
    description:
      'Lists the authorized LINE conversations and participants, one row for each `accountId`, `chatType` and `chatId`. Number the list with `no`. Show the list for the user to choose a chat. When the user replies with a number, take `accountId`, `chatType` and `chatId` of that `no` from the most recent `list_targets` result and pass them to the query tool. `role: "primary_admin"` is the direct chat of the Primary Admin with the Agent account.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        accountId: { type: 'string', description: 'Keeps only the rows of this LINE account.' },
        chatType: { type: 'string', enum: ChatTypeSchema.options },
        query: { type: 'string', description: 'Keeps only the rows whose conversation title, `chatId`, member name, nickname or member ID contains `query` (case-insensitive).' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      },
    },
  },
  {
    name: 'query_target_messages',
    description:
      'Searches the archived LINE messages of one target in the authorized accounts. The newest message is first. A page has 200 messages at most. When `hasMore` is true, call again with the same filters and `cursor` = `nextCursor`. Repeat until `hasMore` is false. Process the messages page by page. Say that a time window is empty or complete only when the last page has `hasMore=false`.' + EVENT_ROW_GUIDANCE,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        accountId: { type: 'string' },
        target: { type: 'string', description: 'Conversation title, `chatId`, speaker `displayName` or `senderId`. A number is the `no` in the most recent `list_targets` result.' },
        chatType: { type: 'string', enum: ChatTypeSchema.options },
        chatId: { type: 'string' },
        conversationTitle: { type: 'string' },
        senderId: { type: 'string' },
        senderName: { type: 'string' },
        text: { type: 'string' },
        limit: { type: 'integer', minimum: 1, default: 50, description: 'Page size. A value above 200 becomes 200.' },
        cursor: { type: 'string', maxLength: 512, description: 'Take the `nextCursor` of the previous page of the same query.' },
      },
    },
  },
  {
    name: 'query_target_messages_by_time',
    description:
      'Searches the archived LINE messages in the time window [`from`, `to`]. Format of `from` and `to`: ISO-8601 datetime with offset, or `YYYY-MM-DD`. A `YYYY-MM-DD` value is a full day in Taiwan time (Asia/Taipei, UTC+08:00): `from` starts at 00:00:00.000 and `to` ends at 23:59:59.999. With a time condition, use the smallest time range. To read all chats: omit every target field and give `from`. One call returns the messages of all readable chats. Each message has `accountId`, `chatType`, `chatId` and `conversationTitle`. To read one chat: give a target field. A number is the `no` in the most recent `list_targets` result. `from` is required when no target field is given. Call `list_active_chats` first to see which chats have new messages and how many. Then read only the chats that you need with `chatId`. Filters: `excludeChatIds` skips chats. `kinds` keeps and `excludeKinds` drops message kinds: give `kinds` or `excludeKinds`, not both. `direction` keeps only inbound or only outbound messages. The four filters apply to every page. Send the same values with `cursor`. The oldest message is first. A page has 200 messages at most. When `hasMore` is true, call again with the same filters and `cursor` = `nextCursor`. Repeat until `hasMore` is false. Process the messages page by page. Say that a time window is empty or complete only when the last page has `hasMore=false`.' + EVENT_ROW_GUIDANCE,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        accountId: { type: 'string' },
        target: { type: 'string', description: 'Conversation title, `chatId`, speaker `displayName` or `senderId`. Omit to read all chats.' },
        chatType: { type: 'string', enum: ChatTypeSchema.options },
        chatId: { type: 'string' },
        conversationTitle: { type: 'string' },
        senderId: { type: 'string' },
        senderName: { type: 'string' },
        text: { type: 'string' },
        from: { type: 'string', description: 'Start of the window. ISO-8601 with offset, or `YYYY-MM-DD` (starts at 00:00:00.000 Taiwan time, Asia/Taipei).' },
        to: { type: 'string', description: 'End of the window. ISO-8601 with offset, or `YYYY-MM-DD` (ends at 23:59:59.999 Taiwan time, Asia/Taipei).' },
        ...MESSAGE_FILTER_JSON_PROPERTIES,
        limit: { type: 'integer', minimum: 1, default: 50, description: 'Page size. A value above 200 becomes 200.' },
        cursor: { type: 'string', maxLength: 512, description: 'Take the `nextCursor` of the previous page of the same query.' },
      },
    },
  },
  {
    name: 'list_active_chats',
    description:
      'Lists the chats that have messages in the time window [`from`, `to`]. Each chat has the message count, the number of different senders and the time of the newest message. Call this tool first to see which chats have new messages and how many. Then read only the chats that you need with `query_target_messages_by_time` (give `chatId`, and `accountId` when needed). `to` is optional. Format of `from` and `to`: ISO-8601 datetime with offset, or `YYYY-MM-DD` (a full day in Taiwan time, Asia/Taipei, UTC+08:00). The counts are the messages that `query_target_messages_by_time` returns for the same window and filters. `excludeChatIds`, `direction`, `kinds` and `excludeKinds` work as in that tool. Give `kinds` or `excludeKinds`, not both. The newest chat is first. `limit` defaults to 200. A value above 500 becomes 500. When `truncated` is true, more chats exist: use a smaller window or add a filter.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        from: { type: 'string', description: 'Start of the window. ISO-8601 with offset, or `YYYY-MM-DD` (starts at 00:00:00.000 Taiwan time, Asia/Taipei).' },
        to: { type: 'string', description: 'End of the window. ISO-8601 with offset, or `YYYY-MM-DD` (ends at 23:59:59.999 Taiwan time, Asia/Taipei).' },
        accountId: { type: 'string' },
        chatType: { type: 'string', enum: ChatTypeSchema.options },
        ...MESSAGE_FILTER_JSON_PROPERTIES,
        limit: { type: 'integer', minimum: 1, default: MCP_ACTIVE_CHATS_DEFAULT_LIMIT, description: 'Maximum chats returned. A value above 500 becomes 500.' },
      },
      required: ['from'],
    },
  },
  {
    name: 'list_chat_notes', description: 'Lists the saved Note archives of the chat that you name with `accountId`, `chatType` and `chatId`.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { accountId: { type: 'string' }, chatType: { type: 'string', enum: ['direct', 'group', 'room'] }, chatId: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 }, cursor: { type: 'string', maxLength: 512 } }, required: ['accountId', 'chatType', 'chatId'] },
  },
  {
    name: 'get_chat_note', description: 'Reads one saved Note archive. Give the chat (`accountId`, `chatType`, `chatId`) and `noteId` (the stable post ID).',
    inputSchema: { type: 'object', additionalProperties: false, properties: { accountId: { type: 'string' }, chatType: { type: 'string', enum: ['direct', 'group', 'room'] }, chatId: { type: 'string' }, noteId: { type: 'string' } }, required: ['accountId', 'chatType', 'chatId', 'noteId'] },
  },
  {
    name: 'list_chat_albums', description: 'Lists the saved Album archives of the chat that you name with `accountId`, `chatType` and `chatId`.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { accountId: { type: 'string' }, chatType: { type: 'string', enum: ['direct', 'group', 'room'] }, chatId: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 }, cursor: { type: 'string', maxLength: 512 } }, required: ['accountId', 'chatType', 'chatId'] },
  },
  {
    name: 'get_chat_album', description: 'Reads one saved Album archive. Give the chat (`accountId`, `chatType`, `chatId`) and `albumId` (the stable album ID). The result has bounded photo metadata and image availability.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { accountId: { type: 'string' }, chatType: { type: 'string', enum: ['direct', 'group', 'room'] }, chatId: { type: 'string' }, albumId: { type: 'string' } }, required: ['accountId', 'chatType', 'chatId', 'albumId'] },
  },
];
