import {
  ChatTypeSchema,
  EXTERNAL_SESSION_KEY_PATTERN,
  EXTERNAL_SESSION_LABEL_MAX_CHARS,
  LIST_SEND_TARGETS_TOOL_NAME,
  SEND_TO_TARGET_TOOL_NAME,
} from '@line-agent/contracts';

/**
 * Local MCP LINE send tools. The external endpoint is loopback-only and rechecks account/write authority per call.
 */
export const LIST_SEND_TARGETS_TOOL_DEFINITION = {
  name: LIST_SEND_TARGETS_TOOL_NAME,
  description:
    'Lists the LINE chats that the Agent account can send to (direct chats, groups and rooms only) whose title, member name or nickname contains `query`. Call this tool first with the name that the admin gave. When one row matches: send to that row. When many rows match: show the admin a numbered list (use `no`) and wait for the choice in the next message. When no row matches: tell the admin. Pass `chatType` and `chatId` of the chosen row to `send_to_target`. ' +
    '`role: "primary_admin"` is the Primary Admin. A `query` such as 管理員, 主要管理者, admin or me returns that row first. The result has a top-level `accountId`. Use it as the `accountId` of a schedule delivery target. ' +
    'When a message ends with `[聯絡人卡片] 名稱（mid: …）`: that contact is the send target. Call this tool with that mid or name. Take the row with `chatType: "direct"` and `chatId` equal to that mid. When no row matches: tell the user.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { query: { type: 'string', minLength: 1, maxLength: 100, description: 'Name to match (case-insensitive substring).' } },
    required: ['query'],
  },
} as const;
export const SEND_TO_TARGET_TOOL_DEFINITION = {
  name: SEND_TO_TARGET_TOOL_NAME,
  description:
    'Sends messages to one LINE chat of the Agent account (`chatType` `direct`, `group`, `room` or `community`). `chatId` of a direct chat can be the user MID (`u` + 32 hex characters) of a friend of the Agent account. A chat with that friend need not exist. A member of a group or room who is not a friend gets no new direct chat. The tool refuses non-friends, blocked users and the Agent account itself with code `not_friend`. For `not_friend`: reply to the person "請對方先加 Agent 為好友" and send to that MID no more. Each item becomes one LINE message. The tool sends the items in order. Item types: `{type:"text", text}` (up to 5000 characters). `{type:"message", accountId, chatType, chatId, messageId}` forwards an archived message (take the ids from the `query_target_messages` results; text, images and files are forwarded). `{type:"attachment", attachmentId}` sends a stored attachment. `{type:"file", path}` sends a file in the authorized workspace (the job workspace for internal calls, the configured Agent workspace for external local calls), or in a project folder that is bound to this chat and that the job may read; give a project folder file by its own path. `jpg`, `jpeg`, `png` and `gif` files go as images. Other files go as files. Images: 20 MiB at most. Files: 100 MiB at most. Files can go to direct and group chats only. Images can go to direct, group and community chats. A room takes text only. A call has 10 items at most. A job has 30 items at most. The result has a status for each item: `sent`, `failed`, `unknown` or `skipped`. The first `failed` or `unknown` item stops the call. The later items are `skipped`. When an item has status `unknown`: tell the admin. Send that item once only, because the item may be delivered. A reply to the sent message starts no run by itself. To act on a reply: create a task with `task_create`; the task run sends the message and sets the message trigger.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      chatType: { type: 'string', enum: ['direct', 'group', 'room', 'community'] },
      chatId: { type: 'string', minLength: 1, description: 'Take `chatId` from `list_send_targets`. For a direct chat, the user MID (`u` + 32 hex characters) of a friend of the Agent account is also valid.' },
      items: {
        type: 'array', minItems: 1, maxItems: 10,
        items: {
          oneOf: [
            { type: 'object', additionalProperties: false, required: ['type', 'text'],
              properties: { type: { const: 'text' }, text: { type: 'string', minLength: 1, maxLength: 5000 } } },
            { type: 'object', additionalProperties: false, required: ['type', 'accountId', 'chatType', 'chatId', 'messageId'],
              properties: { type: { const: 'message' }, accountId: { type: 'string', minLength: 1 }, chatType: { type: 'string', enum: ChatTypeSchema.options },
                chatId: { type: 'string', minLength: 1 }, messageId: { type: 'string', minLength: 1 } } },
            { type: 'object', additionalProperties: false, required: ['type', 'attachmentId'],
              properties: { type: { const: 'attachment' }, attachmentId: { type: 'string', minLength: 1 } } },
            { type: 'object', additionalProperties: false, required: ['type', 'path'],
              properties: { type: { const: 'file' }, path: { type: 'string', minLength: 1, maxLength: 1024, description: 'Path inside the authorized Agent workspace (a relative path starts at the workspace), or the full path of a file inside a project folder bound to this chat.' } } },
          ],
        },
      },
    },
    required: ['chatType', 'chatId', 'items'],
  },
} as const;
export const SEND_TOOLS =[LIST_SEND_TARGETS_TOOL_DEFINITION, SEND_TO_TARGET_TOOL_DEFINITION] as const;

/**
 * send_to_target of a whitelisted member. The member sends files of a project folder (bound to this chat) to this chat only.
 * list_send_targets is not offered to a member.
 */
export const MEMBER_SEND_TO_TARGET_TOOL_DEFINITION = {
  name: SEND_TO_TARGET_TOOL_NAME,
  description:
    'Sends files of a project folder to this chat. `chatType` and `chatId` must name this chat. Each item is `{type:"file", path}`: `path` is the full path of a file inside a project folder that is bound to this chat. ' +
    '`jpg`, `jpeg`, `png` and `gif` files go as images. Other files go as files. Images: 20 MiB at most. Files: 100 MiB at most. Files go to direct and group chats only. A call has 10 items at most. A job has 30 items at most. ' +
    'The result has a status for each item: `sent`, `failed`, `unknown` or `skipped`. The first `failed` or `unknown` item stops the call. The later items are `skipped`. ' +
    'When an item has status `unknown`: tell the user. Send that item once only, because the item may be delivered.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      chatType: { type: 'string', enum: ['direct', 'group', 'room', 'community'], description: 'The type of this chat.' },
      chatId: { type: 'string', minLength: 1, description: 'The id of this chat.' },
      items: {
        type: 'array', minItems: 1, maxItems: 10,
        items: {
          type: 'object', additionalProperties: false, required: ['type', 'path'],
          properties: { type: { const: 'file' }, path: { type: 'string', minLength: 1, maxLength: 1024, description: 'Full path of a file inside a project folder bound to this chat.' } },
        },
      },
    },
    required: ['chatType', 'chatId', 'items'],
  },
} as const;

/**
 * External endpoint only (docs/design/external-session-reply.md). send_to_target there has the optional `session`; the built-in
 * Agent never sees it.
 */
export const EXTERNAL_SEND_TO_TARGET_TOOL_DEFINITION = {
  ...SEND_TO_TARGET_TOOL_DEFINITION,
  description: `${SEND_TO_TARGET_TOOL_DEFINITION.description} ` +
    'Add `session` when you want the Primary Admin or a contact to answer you. Use `session` only when the target is a direct chat (the Primary Admin, or a contact that `list_send_targets` lists). Group and room targets refuse `session`. ' +
    '`session.key` is a stable string that you create once and use in every call of the same task. `session.label` is a short name of the task. ' +
    'For the direct chat of the Primary Admin, the tool puts 【label #n】 in front of the first text item. When no item is text, the tool sends the tag as a text message first. ' +
    'For a contact, the tool sends the message as written and adds no tag. ' +
    'When the admin quotes (replies to) one of these messages in LINE, or a contact replies in the chat (24 hours after your last send): call `wait_for_admin_reply` with the same key to get the answer.',
  inputSchema: {
    ...SEND_TO_TARGET_TOOL_DEFINITION.inputSchema,
    properties: {
      ...SEND_TO_TARGET_TOOL_DEFINITION.inputSchema.properties,
      session: {
        type: 'object', additionalProperties: false, required: ['key', 'label'],
        properties: {
          key: { type: 'string', pattern: EXTERNAL_SESSION_KEY_PATTERN.source, minLength: 8, maxLength: 128, description: 'Stable session key, 8 to 128 characters of A-Z, a-z, 0-9, _ and -.' },
          label: { type: 'string', minLength: 1, maxLength: EXTERNAL_SESSION_LABEL_MAX_CHARS, description: 'Short display name of the session, 1 to 24 characters.' },
        },
      },
    },
  },
} as const;
export const EXTERNAL_SEND_TOOLS = [LIST_SEND_TARGETS_TOOL_DEFINITION, EXTERNAL_SEND_TO_TARGET_TOOL_DEFINITION] as const;
