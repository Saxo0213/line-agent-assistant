import {
  AGENT_SCHEDULE_CHAT_NUMBER_METRICS,
  AGENT_SCHEDULE_MESSAGE_DIRECTIONS,
  AGENT_SCHEDULE_MESSAGE_KINDS,
  AGENT_SCHEDULE_NUMBER_OPS,
  CREATE_SCHEDULE_TOOL_NAME,
  DELETE_SCHEDULE_TOOL_NAME,
  LIST_SCHEDULES_TOOL_NAME,
  UPDATE_SCHEDULE_TOOL_NAME,
} from '@line-agent/contracts';

/**
 * Local MCP schedule tools. A job started by a schedule cannot mutate schedules.
 */
const RECURRENCE_JSON_SCHEMA = {
  description: 'When the schedule fires. `once {at}`. `once {inMinutes: 1..10080}` (one run that many minutes from now; use it for "in 5 minutes" / 5 分鐘後). `daily {time}`. `weekly {days (0=Sunday..6=Saturday), time}`. `interval {everyMinutes (5..10080), anchorAt}`. `cron {expression}` (5 fields: minute hour day-of-month month day-of-week). `time` is HH:mm in the schedule timezone. `at` and `anchorAt` are ISO-8601 datetimes with offset.',
  oneOf: [
    {type:'object',additionalProperties:false,required:['kind'],properties:{kind:{const:'message'}},description:'A new matching message fires the schedule (`message_forward` only). No time is needed.'},
    { type: 'object', additionalProperties: false, required: ['kind', 'at'], properties: { kind: { const: 'once' }, at: { type: 'string' } } },
    { type: 'object', additionalProperties: false, required: ['kind', 'inMinutes'], properties: { kind: { const: 'once' }, inMinutes: { type: 'integer', minimum: 1, maximum: 10080 } } },
    { type: 'object', additionalProperties: false, required: ['kind', 'time'], properties: { kind: { const: 'daily' }, time: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' } } },
    { type: 'object', additionalProperties: false, required: ['kind', 'days', 'time'],
      properties: { kind: { const: 'weekly' }, days: { type: 'array', minItems: 1, maxItems: 7, uniqueItems: true, items: { type: 'integer', minimum: 0, maximum: 6 } }, time: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' } } },
    { type: 'object', additionalProperties: false, required: ['kind', 'everyMinutes', 'anchorAt'],
      properties: { kind: { const: 'interval' }, everyMinutes: { type: 'integer', minimum: 5, maximum: 10080 }, anchorAt: { type: 'string' } } },
    { type: 'object', additionalProperties: false, required: ['kind', 'expression'], properties: { kind: { const: 'cron' }, expression: { type: 'string', maxLength: 256 } } },
  ],
} as const;
export const LIST_SCHEDULES_TOOL_DEFINITION = {
  name: LIST_SCHEDULES_TOOL_NAME,
  description: 'Lists the scheduled triggers with the next fire time and the last outcome of each. Each schedule has `execution` (`program`: Main does all the work; `agent`: an Agent job does the work) and `mayUseLlm` (true when a run can start an LLM). The default result has the enabled schedules only. When the user asks about disabled or all schedules: pass `status: "disabled"` or `status: "all"`. Before you update, delete or re-enable a schedule: call this tool with `status: "all"` to get its `scheduleId`. The system skips a missed fire time. When the last run still runs, the system skips the fire.',
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: { status: { type: 'string', enum: ['active', 'disabled', 'all'], default: 'active', description: '`active`: enabled schedules only (default). `disabled`: disabled schedules only. `all`: both.' } },
  },
} as const;
const READ_TARGET_JSON_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['accountId', 'chatType', 'chatId'],
  properties: { accountId: { type: 'string' }, chatType: { type: 'string', enum: ['direct', 'group', 'room', 'community', 'thread'] }, chatId: { type: 'string' }, title: { type: 'string', maxLength: 200 } },
} as const;

const SEND_TARGET_JSON_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['accountId', 'chatType', 'chatId'],
  properties: { accountId: { type: 'string' }, chatType: { type: 'string', enum: ['direct', 'group', 'room', 'community'] }, chatId: { type: 'string' }, title: { type: 'string', maxLength: 200 } },
} as const;
const NUMBER_OPS_JSON = [...AGENT_SCHEDULE_NUMBER_OPS];
const TEXT_VALUE_JSON = { oneOf: [{ type: 'string', minLength: 1, maxLength: 256 }, { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string', minLength: 1, maxLength: 256 } }] } as const;
const RULE_LEAF_JSON = { oneOf: [
  { type: 'object', additionalProperties: false, required: ['metric', 'op', 'value'],
    properties: { metric: { enum: [...AGENT_SCHEDULE_CHAT_NUMBER_METRICS] }, op: { enum: NUMBER_OPS_JSON }, value: { type: 'integer', minimum: 0 } } },
  { type: 'object', additionalProperties: false, required: ['metric', 'op', 'value', 'keywords'],
    properties: { metric: { const: 'chat.keywordHits' }, op: { enum: NUMBER_OPS_JSON }, value: { type: 'integer', minimum: 0 },
      keywords: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 50 } } } },
  { type: 'object', additionalProperties: false, required: ['metric', 'op', 'value'],
    properties: { metric: { enum: ['chat.id', 'chat.type'] }, op: { enum: ['==', '!=', 'in', 'not_in'] }, value: TEXT_VALUE_JSON } },
] } as const;
const MESSAGE_LEAF_JSON = { oneOf: [
  { type: 'object', additionalProperties: false, required: ['metric', 'op', 'value'],
    properties: { metric: { enum: ['message.direction', 'message.kind'] }, op: { enum: ['==', '!=', 'in', 'not_in'] },
      value: { description: '`message.direction`: `inbound` or `outbound`. `message.kind`: ' + AGENT_SCHEDULE_MESSAGE_KINDS.join(', ') + '. Use a string for `==` and `!=`. Use an array (1..100) for `in` and `not_in`.',
        oneOf: [{ type: 'string', enum: [...AGENT_SCHEDULE_MESSAGE_DIRECTIONS, ...AGENT_SCHEDULE_MESSAGE_KINDS] },
          { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string', enum: [...AGENT_SCHEDULE_MESSAGE_DIRECTIONS, ...AGENT_SCHEDULE_MESSAGE_KINDS] } }] } } },
  { type: 'object', additionalProperties: false, required: ['metric', 'op', 'value'],
    properties: { metric: { const: 'message.textContains' }, op: { enum: ['any_of', 'none_of'] },
      value: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 50 } } } },
] } as const;
/** A condition: a leaf, or a group {all}/{any} of leaves and groups, two group levels at most. */
const conditionJson = <L extends object>(leaf: L) => {
  const group = <C extends object>(child: C) => ({ oneOf: [
    { type: 'object', additionalProperties: false, required: ['all'], properties: { all: { type: 'array', minItems: 1, maxItems: 50, items: child } } },
    { type: 'object', additionalProperties: false, required: ['any'], properties: { any: { type: 'array', minItems: 1, maxItems: 50, items: child } } },
  ] });
  return { oneOf: [leaf, group({ oneOf: [leaf, group(leaf)] })] };
};
/** The pointer that create_schedule and update_schedule carry; the rules are in the message_forward variant of `task`. */
const MESSAGE_FORWARD_SENTENCE = 'Message forwarding: use `task.type: "message_forward"` and `recurrence: {kind: "message"}`. The `task` field gives the rules.';
const MESSAGE_FORWARD_TOOL_GUIDANCE =
  'Immediate message forwarding fires on an event and needs no time. Use recurrence {kind:"message"}. ' +
  'Sender rule: task {type:"message_forward",match:{mode:"sender"},sender:{accountId:"<source-accountId>",mid:"<sender-MID>"}}. Take `sender.mid` from `senderId` in the `query_target_messages` results. Take `sender.accountId` from the selected source target. `sender.label` is optional display text. ' +
  'Contains rule: task {type:"message_forward",match:{mode:"contains",keywords:["<literal>"]}}. ' +
  'Exact rule: task {type:"message_forward",match:{mode:"exact",text:"<literal>"}}. ' +
  'Photo text rule (照片裡的字 / 照片文字包含 / 照片有寫…): task {type:"message_forward",match:{mode:"image_text",keywords:["<literal>"],verifyUnclear:true},actions:{forward:true,notify:false,agent:{target:<same as delivery.target>}}} with a `line_target` delivery. `actions.forward` must be true. When `verifyUnclear` is true, `actions.agent` is required. When the user says that unclear photos can be skipped: set `verifyUnclear:false`. The `image_text` mode checks photos only. ' +
  'Mention rule (@mentions): task {type:"message_forward",match:{mode:"mention",admin?:boolean,members?:[{accountId,mid,label?}],all?:boolean}}. `admin` = mentions of the Primary Admin. `members` = up to 20 account+MID pairs. `all` = @All. Give at least one of them. ' +
  'Optional task.actions = {forward:boolean (default true: forward the original message to `delivery`), notify:boolean (default false: show one desktop notification), agent:null|{prompt?:string,target:{accountId,chatType,chatId}} (start one Agent job per matching message; the Agent job may send its result to `target`), todo:boolean (default false: add one todo to the group todo list for each matching message of a group or room; not for photo text rules)}. At least one action must be on. ' +
  'Resolve source targets with `list_targets`. An empty `targets` array means every readable chat of the Agent and Primary Admin accounts. ' +
  'Delivery: when `actions.forward` is true, use {mode:"line_target",target:{accountId:"<list_send_targets.accountId>",chatType:"direct",chatId:"<selected target.chatId>"}}; `group` is also valid. Take `accountId` from the top-level `list_send_targets` output. Take `chatType` and `chatId` from the selected target row. `title` is optional. When `actions.forward` is false, use {mode:"record_only"}. ' +
  'These task and target keys replace the general summary/custom defaults and the general request-for-time wording.';
const SCHEDULE_TASK_PROPERTIES = {
  jitterMinutes: { type: 'integer', minimum: 0, maximum: 5, description: 'Each run starts a random 0..N minutes (whole seconds) after the scheduled time and before the next occurrence. `0` means no delay (default on create). When the user asks for a random or irregular start time: set it.' },
  targets: { type: 'array', maxItems: 20, items: READ_TARGET_JSON_SCHEMA,
    description: 'Chats that the run reads (groups, rooms, direct chats and communities), up to 20, each one unique. For `message_forward`, empty means every readable chat. Use only chats that the user names in the current request. Take chats from the current request only. When the user names no chat: leave `targets` empty. Resolve each chat with `list_targets` and use its exact `accountId`, `chatType` and `chatId`. The local Agent room is not a valid target.' },
  task: { description: 'What the run does. `custom` (default): runs `prompt` as written. `summary {focus?}`: a summary of the window for each target that follows the linejs-summary rules; needs `targets`. `keyword_digest {keywords: 1..20}`: lists the messages that match any keyword; needs `targets`. For `summary` and `keyword_digest`, `prompt` is optional extra instructions. `new_messages {messageFilter?, rules?, maxMessagesPerChat?, maxTextChars?, sendWhenEmpty?}`: a program task. Main reads the new messages of the window and lists them (empty `targets` = every readable chat). Main runs an LLM only for chats whose rule says `then="llm"`. Use it to list or filter the messages of a scheduled time window. Immediate original forwarding uses `message_forward` and a message event recurrence. `messageFilter` keeps only the matching messages (metrics `message.direction` and `message.kind` with ops `==` `!=` `in` `not_in`; `message.textContains` with `any_of` or `none_of`). `rules` (at most 20; for each chat the first rule whose `when` is true decides; when no rule is true, the result is `list`): `when` is a condition on `chat.messageCount`, `chat.senderCount`, `chat.textChars`, `run.messageCount`, `run.chatCount`, `run.listedChars` (ops `>` `>=` `<` `<=` `==` `!=`; integer value), `chat.keywordHits` (same ops, plus `keywords` 1..20), `chat.id` or `chat.type` (ops `==` `!=` `in` `not_in`). `then` is `list` (send the messages), `skip` (drop the chat) or `llm` (an Agent summarizes the chat). A condition is a leaf {metric, op, value} or a group {all:[…]} / {any:[…]} that nests at most 2 levels. A task has at most 50 leaves in `messageFilter` and `rules` together. `maxMessagesPerChat` 1..200 (default 20). `maxTextChars` 20..2000 (default 200). `sendWhenEmpty` (default false): when true, Main sends one notice line if nothing is to be listed. Delivery is `primary_admin` or `line_target`. Example: {type:"new_messages", messageFilter:{metric:"message.direction",op:"==",value:"inbound"}, rules:[{when:{metric:"chat.id",op:"==",value:"<chatId>"},then:"skip"},{when:{any:[{metric:"chat.messageCount",op:">",value:20},{metric:"run.listedChars",op:">",value:2000}]},then:"llm"}]}. `message {text}`: a fixed system message (alarm, reminder, fixed notice). Main sends it at fire time with no Agent run. Use it for every 提醒我… / 鬧鐘 / 定時通知 request. `text` is the wording of the user as written (1..5000 chars). `text` can contain {{date}} (YYYY-MM-DD), {{time}} (HH:mm) and {{weekday}} (星期一…星期日), filled in Asia/Taipei. Leave out `targets`, `window` and `prompt`. Delivery is `primary_admin` or `line_target`.',
    oneOf: [
      {type:'object',additionalProperties:false,required:['type','match'],description:'Immediate message rule. ' + MESSAGE_FORWARD_TOOL_GUIDANCE + ' Forwarding uses no AI. Literal text is case-sensitive. A sender-only rule also forwards attachment-only receipts. Images and files go as the original. Video and audio go as files. The rule forwards new messages only, and only when the send is certain.',
        properties:{type:{const:'message_forward'},match:{oneOf:[
          {type:'object',additionalProperties:false,required:['mode','keywords'],description:'Use mode:"contains" with 1..20 literal keywords.',properties:{mode:{const:'contains'},keywords:{type:'array',minItems:1,maxItems:20,items:{type:'string',minLength:1,maxLength:200}}}},
          {type:'object',additionalProperties:false,required:['mode','text'],description:'Use mode:"exact" with the exact message text.',properties:{mode:{const:'exact'},text:{type:'string',minLength:1,maxLength:20000}}},
          {type:'object',additionalProperties:false,required:['mode','keywords'],description:'Use `mode:"image_text"` for a new photo whose text contains one of 1..20 literal keywords. The local OCR engine reads the text (no AI). `verifyUnclear` (default true): a photo that is unclear or a near match goes to the Agent job in `actions.agent`. The Agent job sends the photo only when it confirms a keyword.',properties:{mode:{const:'image_text'},keywords:{type:'array',minItems:1,maxItems:20,items:{type:'string',minLength:1,maxLength:200}},verifyUnclear:{type:'boolean',default:true}}},
          {type:'object',additionalProperties:false,required:['mode'],description:'Use mode:"sender" with the separate sender object.',properties:{mode:{const:'sender'}}},
          {type:'object',additionalProperties:false,required:['mode'],description:'Use `mode:"mention"` for a new message that mentions the Primary Admin (`admin`), one of the listed `members` (account + MID), or everyone (`all`). Give at least one of them.',properties:{mode:{const:'mention'},admin:{type:'boolean',default:false},members:{type:'array',maxItems:20,items:{type:'object',additionalProperties:false,required:['accountId','mid'],properties:{accountId:{type:'string'},mid:{type:'string',description:'LINE member MID.'},label:{type:'string',maxLength:200}}}},all:{type:'boolean',default:false}}}]},
          actions:{type:'object',additionalProperties:false,description:'What a matching message does. When omitted: forward only. At least one action must be on. `forward` needs a `line_target` delivery. Without `forward`, the delivery is `record_only`.',properties:{forward:{type:'boolean',default:true},notify:{type:'boolean',default:false},todo:{type:'boolean',default:false,description:'`true`: add one todo to the group todo list for each matching message of a group or room. Not allowed in a photo text rule.'},agent:{description:'`null`: no Agent job. Otherwise: one Agent job for each matching message. The Agent job may send its result once to `target` (a direct, group or room chat of the Agent account).',oneOf:[{type:'null'},{type:'object',additionalProperties:false,required:['target'],properties:{prompt:{type:'string',maxLength:4000,description:'Instruction for the Agent. When empty, the Agent decides how to handle the message.'},target:{...SEND_TARGET_JSON_SCHEMA,description:'Take `accountId` from the top level of the `list_send_targets` result. Take `chatType` and `chatId` from the selected row.'}}}]}}},
          sender:{type:'object',additionalProperties:false,required:['accountId','mid'],description:'Use when `match.mode` is `sender`. `accountId` is the account of a selected source. `mid` is the LINE sender MID. `label` is optional.',properties:{accountId:{type:'string',description:'Exact `accountId` of one selected source target.'},mid:{type:'string',description:'LINE sender MID.'},label:{type:'string',maxLength:200}}}}},
      { type: 'object', additionalProperties: false, required: ['type'], properties: { type: { const: 'custom' } } },
      { type: 'object', additionalProperties: false, required: ['type', 'text'], properties: { type: { const: 'message' }, text: { type: 'string', minLength: 1, maxLength: 5000 } } },
      { type: 'object', additionalProperties: false, required: ['type'], properties: { type: { const: 'summary' }, focus: { type: 'string', maxLength: 500 } } },
      { type: 'object', additionalProperties: false, required: ['type', 'keywords'],
        properties: { type: { const: 'keyword_digest' }, keywords: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 50 } } } },
      { type: 'object', additionalProperties: false, required: ['type'],
        properties: { type: { const: 'new_messages' }, messageFilter: conditionJson(MESSAGE_LEAF_JSON),
          rules: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false, required: ['when', 'then'],
            properties: { when: conditionJson(RULE_LEAF_JSON), then: { enum: ['list', 'skip', 'llm'] } } } },
          maxMessagesPerChat: { type: 'integer', minimum: 1, maximum: 200, default: 20 }, maxTextChars: { type: 'integer', minimum: 20, maximum: 2000, default: 200 },
          sendWhenEmpty: { type: 'boolean', default: false } } },
    ] },
  window: { description: 'The messages that the run covers, ending at the fire time. `since_last_run` (default): from the last submitted run (or one recurrence period). `lookback {minutes: 5..10080}`. The window is 7 days at most.',
    oneOf: [
      { type: 'object', additionalProperties: false, required: ['mode'], properties: { mode: { const: 'since_last_run' } } },
      { type: 'object', additionalProperties: false, required: ['mode', 'minutes'], properties: { mode: { const: 'lookback' }, minutes: { type: 'integer', minimum: 5, maximum: 10080 } } },
    ] },
  delivery: { description: 'Where the result goes. `primary_admin` (default; omit `delivery`): the job sends the final result to the Primary Admin by LINE. 我 / 給我 / 傳給我 means the Primary Admin. `record_only`: the job reply stays in the schedule run history and nothing is sent (Agent tasks only; not for `message`). `line_target {target}`: use it when the user names another chat. Resolve `target` with `list_send_targets` (a direct chat, group or room of the Agent account). For `message_forward`: use `line_target` when `actions.forward` is on (default) and `record_only` when it is off. Example: {mode:"line_target",target:{accountId:"<list_send_targets.accountId>",chatType:"direct",chatId:"<selected target.chatId>"}}; `group` is also valid. Take `accountId` from the top level of the result. Take `chatType` and `chatId` from the selected target row. `title` is optional.',
    oneOf: [
      { type: 'object', additionalProperties: false, required: ['mode'], properties: { mode: { const: 'primary_admin' } } },
      { type: 'object', additionalProperties: false, required: ['mode'], properties: { mode: { const: 'record_only' } } },
      { type: 'object', additionalProperties: false, required: ['mode', 'target'], properties: { mode: { const: 'line_target' }, target: { ...SEND_TARGET_JSON_SCHEMA, description: 'Take `accountId` from the top level of the `list_send_targets` result. Take `chatType` and `chatId` from the selected row. `title` is optional; give it as a string.' } } },
    ] },
} as const;
export const CREATE_SCHEDULE_TOOL_DEFINITION = {
  name: CREATE_SCHEDULE_TOOL_NAME,
  description: 'Creates a scheduled trigger. For each field that the user did not give: use the default. There are two kinds of schedule. Program (`message`, `new_messages`): Main does all the work and uses no LLM, except for chats where a rule says `then: "llm"`. Agent (`custom`, `summary`, `keyword_digest`): each run starts an Agent for work that needs judgment. ' + MESSAGE_FORWARD_SENTENCE + ' A `message_forward` rule forwards or notifies without an AI job. For a request to list the messages of a time window: use `new_messages`. For a condition such as "too many messages means summarize": use a rule with `then: "llm"`. Defaults: `delivery` is the Primary Admin (我 / 給我 means the Primary Admin: omit `delivery`). `task` is `summary` when the user names chats (`targets`), else `custom` with the request as `prompt` and empty `targets` (`message_forward` needs its own task). At each run the Agent chooses the chats to read. `window` is since the last run (when the user states a range, pass `window: {mode: "lookback", minutes}`, for example 過去 6 小時 = 360). `timezone` is Asia/Taipei. `provider` is the provider of the current job. `enabled` is true. For "in 5 minutes" / 5 分鐘後: use `recurrence: {kind: "once", inMinutes: 5}`. For a reminder, alarm or fixed notice (提醒我…): use `task: {type: "message", text}` with the reminder text of the user as written. Main sends the text with no Agent run. Resolve chats with `list_targets` (communities included). Use `targets` only for chats that the user names in the current request. Ask a question in only two cases: a chat name matches several conversations; the user gave no time (`message_forward` needs no time). Each run is an unattended job (not the Agent room). A run is a new session unless the user sets the schedule resident in the app. Up to 50 schedules can be enabled. After the call: give `nextFireAtTaipei` as the next run time and `deliveryLabel` as the receiver. Reply with a short summary (target, next run time, range, task, receiver) and use the titles of the chats. Tell the user that they can ask for a change. When the result is `SCHEDULE_LIMIT`: ask the user to disable or delete other schedules first.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['title', 'recurrence'],
    properties: {
      title: { type: 'string', minLength: 1, maxLength: 80 },
      prompt: { type: 'string', maxLength: 4000, description: 'Required for the `custom` task: one or two sentences of what to do. For `summary` and `keyword_digest`: leave it empty unless the user gave extra requirements. The system adds the source, time, range, output and rules.' },
      ...SCHEDULE_TASK_PROPERTIES,
      recurrence: RECURRENCE_JSON_SCHEMA,
      timezone: { type: 'string', maxLength: 64, description: 'IANA timezone. Default Asia/Taipei.' },
      provider: { type: 'string', enum: ['codex', 'claude', 'agy'], description: 'Default: the provider of the current job.' },
      enabled: { type: 'boolean', description: 'Default true.' },
    },
  },
} as const;
export const UPDATE_SCHEDULE_TOOL_DEFINITION = {
  name: UPDATE_SCHEDULE_TOOL_NAME,
  description: 'Changes a scheduled Agent trigger. Fields: any of `title`, `prompt`, `recurrence`, `timezone`, `provider`, `targets`, `task`, `window`, `delivery`, `jitterMinutes`, `enabled` (`false` pauses, `true` resumes). Give only the fields that the user asks to change. Omitted fields keep their current values. The result is the updated schedule with `nextFireAt`. When you update a forwarding rule: keep its current `task` (including `task.actions`), `recurrence`, `targets` and `delivery` unless the user asks to change them. Use `targets` only for chats that the user names in the current request. When the request names no chat: use a `custom` task with the request as `prompt` and empty `targets`. ' + MESSAGE_FORWARD_SENTENCE,
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['scheduleId'],
    properties: {
      scheduleId: { type: 'string' },
      title: { type: 'string', minLength: 1, maxLength: 80 },
      prompt: { type: 'string', maxLength: 4000 },
      ...SCHEDULE_TASK_PROPERTIES,
      recurrence: RECURRENCE_JSON_SCHEMA,
      timezone: { type: 'string', maxLength: 64 },
      provider: { type: 'string', enum: ['codex', 'claude', 'agy'] },
      enabled: { type: 'boolean' },
    },
  },
} as const;
export const DELETE_SCHEDULE_TOOL_DEFINITION = {
  name: DELETE_SCHEDULE_TOOL_NAME,
  description: 'Deletes a scheduled Agent trigger and its run history. The deletion is permanent. Before the call: ask the user to confirm.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['scheduleId'], properties: { scheduleId: { type: 'string' } } },
} as const;
export const SCHEDULE_TOOLS = [LIST_SCHEDULES_TOOL_DEFINITION, CREATE_SCHEDULE_TOOL_DEFINITION, UPDATE_SCHEDULE_TOOL_DEFINITION, DELETE_SCHEDULE_TOOL_DEFINITION] as const;
/** The external client lists every schedule of its readable accounts and changes only the schedules it created. */
export const EXTERNAL_LIST_SCHEDULES_TOOL_DEFINITION = {
  ...LIST_SCHEDULES_TOOL_DEFINITION,
  description: `${LIST_SCHEDULES_TOOL_DEFINITION.description} This tool lists all schedules of your readable accounts. Each schedule has \`managedBy\`: \`external\` (you created it) or \`app\` (created in the app). You can update and delete only \`managedBy: "external"\` schedules.`,
} as const;
export const EXTERNAL_SCHEDULE_TOOLS = [EXTERNAL_LIST_SCHEDULES_TOOL_DEFINITION, CREATE_SCHEDULE_TOOL_DEFINITION, UPDATE_SCHEDULE_TOOL_DEFINITION, DELETE_SCHEDULE_TOOL_DEFINITION] as const;
