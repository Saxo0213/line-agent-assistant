import { z } from 'zod';

/**
 * Memory, skill and Session tools of a direct-chat Agent job. The Dialogue State is written by the app (Turn review), not by a tool. The tools are internal-only (never part of McpToolNameSchema).
 * The owner of a memory or a skill is never an argument: the app derives it from the MCP job identity.
 */
export const SAVE_MEMORY_TOOL_NAME = 'save_memory' as const;
export const SEARCH_MEMORY_TOOL_NAME = 'search_memory' as const;
export const RATE_MEMORY_TOOL_NAME = 'rate_memory' as const;
export const MANAGE_SKILL_TOOL_NAME = 'manage_skill' as const;
export const SEARCH_SKILLS_TOOL_NAME = 'search_skills' as const;
export const SET_SESSION_STATE_TOOL_NAME = 'set_session_state' as const;
/** Port of CliTalkAgent checkpoint_session: the Agent says that a task segment is done. The app sets a flag on the live resident process. */
export const CHECKPOINT_SESSION_TOOL_NAME = 'checkpoint_session' as const;
export const AGENT_MEMORY_TOOL_NAMES = [
  SAVE_MEMORY_TOOL_NAME, SEARCH_MEMORY_TOOL_NAME, RATE_MEMORY_TOOL_NAME, MANAGE_SKILL_TOOL_NAME, SEARCH_SKILLS_TOOL_NAME,
  SET_SESSION_STATE_TOOL_NAME, CHECKPOINT_SESSION_TOOL_NAME,
] as const;
/** The guards of checkpoint_session (CliTalkAgent checkpointMinTurns and checkpointCooldownSeconds). */
export const CHECKPOINT_MIN_TURNS = 30;
export const CHECKPOINT_COOLDOWN_SECONDS = 3600;
export type AgentMemoryToolName = (typeof AGENT_MEMORY_TOOL_NAMES)[number];
export const isAgentMemoryToolName = (name: string): name is AgentMemoryToolName => (AGENT_MEMORY_TOOL_NAMES as readonly string[]).includes(name);

export const AGENT_MEMORY_LIMITS = {
  memoryChars: 500, tags: 8, tagChars: 32, scopeChars: 64, queryChars: 200, defaultSearchLimit: 5, maxSearchLimit: 20,
  skillNameChars: 64, skillDescriptionChars: 300, skillContentChars: 4000,
  topicChars: 200, intentChars: 200, goalChars: 300, userContextChars: 500, recentContextChars: 1000, listItems: 10, listItemChars: 200,
  factItems: 20, interactionStateBytes: 2000,
} as const;

export const SKILL_NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const DEFAULT_MEMORY_SCOPE = 'general';

export const SaveMemoryInputSchema = z.strictObject({
  text: z.string().trim().min(1).max(AGENT_MEMORY_LIMITS.memoryChars),
  tags: z.array(z.string().trim().min(1).max(AGENT_MEMORY_LIMITS.tagChars)).max(AGENT_MEMORY_LIMITS.tags).default([]),
  scope: z.string().trim().min(1).max(AGENT_MEMORY_LIMITS.scopeChars).optional(),
});
export const SearchMemoryInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(AGENT_MEMORY_LIMITS.queryChars),
  limit: z.number().int().min(1).max(AGENT_MEMORY_LIMITS.maxSearchLimit).optional(),
});
export const RateMemoryInputSchema = z.strictObject({ id: z.uuid(), helpful: z.boolean() });

export const SKILL_ACTIONS = ['create', 'update', 'remove', 'list', 'pin', 'unpin', 'archive', 'restore'] as const;
export type SkillAction = (typeof SKILL_ACTIONS)[number];
export const ManageSkillInputSchema = z.strictObject({
  action: z.enum(SKILL_ACTIONS),
  name: z.string().trim().min(1).max(AGENT_MEMORY_LIMITS.skillNameChars).regex(SKILL_NAME_PATTERN, 'name must be kebab-case: lower-case letters and digits joined by single hyphens.').optional(),
  description: z.string().trim().min(1).max(AGENT_MEMORY_LIMITS.skillDescriptionChars).optional(),
  content: z.string().trim().min(1).max(AGENT_MEMORY_LIMITS.skillContentChars).optional(),
}).superRefine((value, context) => {
  const need = (field: 'name' | 'description' | 'content'): void => {
    if (value[field] === undefined) context.addIssue({ code: 'custom', path: [field], message: `${field} is required for ${value.action}.` });
  };
  if (value.action === 'create') { need('name'); need('description'); need('content'); }
  else if (value.action === 'update') {
    need('name');
    if (value.description === undefined && value.content === undefined) context.addIssue({ code: 'custom', path: ['description'], message: 'update needs description or content.' });
  } else if (value.action !== 'list') need('name');
});
export const SearchSkillsInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(AGENT_MEMORY_LIMITS.queryChars),
  limit: z.number().int().min(1).max(AGENT_MEMORY_LIMITS.maxSearchLimit).optional(),
});

const shortText = (max: number) => z.string().trim().min(1).max(max);
const textList = (items: number) => z.array(shortText(AGENT_MEMORY_LIMITS.listItemChars)).max(items);
/** A field that is not in the object stays as it is. A string field with null is cleared. A list field replaces the list. */
export const DialogueStateFieldsSchema = z.strictObject({
  currentTopic: shortText(AGENT_MEMORY_LIMITS.topicChars).nullable().optional(),
  activeIntent: shortText(AGENT_MEMORY_LIMITS.intentChars).nullable().optional(),
  pendingIntents: textList(AGENT_MEMORY_LIMITS.listItems).optional(),
  conversationGoal: shortText(AGENT_MEMORY_LIMITS.goalChars).nullable().optional(),
  userContext: shortText(AGENT_MEMORY_LIMITS.userContextChars).nullable().optional(),
  unresolvedQuestions: textList(AGENT_MEMORY_LIMITS.listItems).optional(),
  confirmedFacts: textList(AGENT_MEMORY_LIMITS.factItems).optional(),
  recentContext: shortText(AGENT_MEMORY_LIMITS.recentContextChars).nullable().optional(),
  /** Keys are merged into the stored object. A key with null is removed. */
  interactionState: z.record(z.string().min(1).max(64), z.union([z.string().max(200), z.number(), z.boolean(), z.null()])).optional(),
});
export type DialogueStateFields = z.infer<typeof DialogueStateFieldsSchema>;
export const SetSessionStateInputSchema = z.strictObject({ state: z.literal('suspended') });

/** The real error codes of the memory tools. They are never merged into one code. */
export type AgentMemoryErrorCode = 'invalid_argument' | 'not_permitted' | 'no_session' | 'not_found' | 'conflict' | 'archive_refused'
  /** checkpoint_session refusals: no live resident process, fewer Turns than the minimum, or the cooldown after the last checkpoint. */
  | 'no_resident' | 'too_few_turns' | 'cooldown';
