import {
  CHECKPOINT_SESSION_TOOL_NAME,
  MANAGE_SKILL_TOOL_NAME,
  RATE_MEMORY_TOOL_NAME,
  SAVE_MEMORY_TOOL_NAME,
  SEARCH_MEMORY_TOOL_NAME,
  SEARCH_SKILLS_TOOL_NAME,
  SET_SESSION_STATE_TOOL_NAME,
  SKILL_ACTIONS,
} from '@line-agent/contracts';

/**
 * Offered only to a job that has a principal (a direct-chat LINE job, an Agent room job); the gate is in McpTokenRepository. The owner of a
 * memory or a skill is the principal of the job: no tool has an owner argument.
 */
export const AGENT_MEMORY_TOOL_DEFINITIONS = [
  {
    name: SAVE_MEMORY_TOOL_NAME,
    description:
      'Saves one fact, preference or decision of the person as a long-term memory. Write a statement (at most 500 characters). Add tags in the language of the person and in English. ' +
      'It returns `saved`, or `duplicate: true` with the memory that exists already.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        text: { type: 'string', minLength: 1, maxLength: 500 },
        tags: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 32 } },
        scope: { type: 'string', minLength: 1, maxLength: 64, description: 'A topic name. Default `general`.' },
      },
      required: ['text'],
    },
    _meta: { 'anthropic/alwaysLoad': true },
  },
  {
    name: SEARCH_MEMORY_TOOL_NAME,
    description: 'Finds the saved memories of the person that match a query. `limit` is at most 20, default 5. Each result has an `id`.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { query: { type: 'string', minLength: 1, maxLength: 200 }, limit: { type: 'integer', minimum: 1, maximum: 20 } },
      required: ['query'],
    },
    _meta: { 'anthropic/alwaysLoad': true },
  },
  {
    name: RATE_MEMORY_TOOL_NAME,
    description: 'Rates one memory by `id`. Use `helpful: true` when the memory helped. Use `helpful: false` when the memory is wrong or old, for example after the person corrects you.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { id: { type: 'string' }, helpful: { type: 'boolean' } },
      required: ['id', 'helpful'],
    },
    _meta: { 'anthropic/alwaysLoad': true },
  },
  {
    name: MANAGE_SKILL_TOOL_NAME,
    description:
      'Manages the skills of the person. A skill holds the steps and the notes of one workflow. `create` and `update` need `name` (kebab-case), `description` (when to use it) and `content` (steps and notes, at most 4000 characters). ' +
      '`list` shows the index; `list` with `name` shows the full skill. `remove`, `pin`, `unpin`, `archive` and `restore` need `name`. Call `search_skills` before `create`.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        action: { type: 'string', enum: [...SKILL_ACTIONS] },
        name: { type: 'string', minLength: 1, maxLength: 64 },
        description: { type: 'string', minLength: 1, maxLength: 300 },
        content: { type: 'string', minLength: 1, maxLength: 4000 },
      },
      required: ['action'],
    },
    _meta: { 'anthropic/alwaysLoad': true },
  },
  {
    name: SEARCH_SKILLS_TOOL_NAME,
    description: 'Finds the skills of the person that match a query. It returns the full steps. `limit` is at most 20, default 5.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { query: { type: 'string', minLength: 1, maxLength: 200 }, limit: { type: 'integer', minimum: 1, maximum: 20 } },
      required: ['query'],
    },
    _meta: { 'anthropic/alwaysLoad': true },
  },
  {
    name: SET_SESSION_STATE_TOOL_NAME,
    description: 'Asks the app to pause this conversation after this turn. Call it with `state: "suspended"` when the person pauses or ends the topic.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { state: { type: 'string', enum: ['suspended'] } },
      required: ['state'],
    },
    _meta: { 'anthropic/alwaysLoad': true },
  },
  {
    name: CHECKPOINT_SESSION_TOOL_NAME,
    // Port of the CliTalkAgent description (mcp_bridge.rs). The app finds the caller from the job: the tool has no argument.
    description:
      '宣告你目前這個任務段落已經完成、沒有待續事項。系統**不會立刻**重置對話——只會掛上旗標，在你下次閒置時（既有的 idle reaper 判斷）才真正翻頁：' +
      '把這段對話精華蒸餾進記憶、切斷 resume 鏈，下次發話時以乾淨狀態接續（脈絡靠記憶注入救回）。' +
      '這是主動版的 Auto-Slim：省下段落之間不必要的脈絡疊加，而不是等到肥了才被動瘦身。' +
      '若因為 session 太年輕（回合數不足）或冷卻中而被拒絕，回應會清楚說明是哪一個護欄擋下、為什麼，你可以據此判斷該不該晚點再試。',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    _meta: { 'anthropic/alwaysLoad': true },
  },
] as const;
