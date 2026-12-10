import { AGENT_ROOM_HISTORY_HINT, formatAskerLine, formatIdentityBlock, outputChannelLine, withIdentityBlock, withMcpSkill, type JobIdentityView } from './mcp-skill.js';

/**
 * Identity of one resident session: the Agent room session, or the session of one LINE chat. The identity of a LINE chat has no
 * account: the session belongs to the Agent role, so a replacement of the Agent account keeps the resident process.
 */
export type ResidentIdentity = readonly ['ui'] | readonly ['line', string, string];

/** The session key of a job, reduced to the fields that name the session. */
export interface ResidentSessionKey {
  accountId: string | null;
  chatType: string | null;
  chatId: string | null;
}

/** Resident identity of a session or chat key. An account-less key is the Agent room. The account of a LINE key is not part of the identity. */
export function residentIdentity(key: ResidentSessionKey): ResidentIdentity {
  if (key.accountId === null || key.chatType === null || key.chatId === null) return ['ui'];
  return ['line', key.chatType, key.chatId];
}

/** The providers that have a resident process: Claude (stream-json process) and AGY (ACP process). */
export type ResidentProvider = 'claude' | 'agy';

/** Resident key = JSON of [provider, identity, generation, sourceId]. The key has no arguments hash. The provider is `claude` unless given. */
export function residentKey(identity: ResidentIdentity, generation: number, sourceId: string, provider: ResidentProvider = 'claude'): string {
  return JSON.stringify([provider, identity, generation, sourceId]);
}

/** Splits a resident key. Returns null when the text is not a valid key. */
export function parseResidentKey(key: string): { provider: ResidentProvider; identity: ResidentIdentity; generation: number; sourceId: string } | null {
  let value: unknown;
  try { value = JSON.parse(key); } catch { return null; }
  if (!Array.isArray(value) || value.length !== 4 || (value[0] !== 'claude' && value[0] !== 'agy')) return null;
  const [provider, identity, generation, sourceId] = value as [ResidentProvider, unknown, unknown, unknown];
  if (typeof generation !== 'number' || !Number.isInteger(generation)) return null;
  if (typeof sourceId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(sourceId)) return null;
  if (!Array.isArray(identity)) return null;
  if (identity.length === 1 && identity[0] === 'ui') return { provider, identity: ['ui'], generation, sourceId };
  if (identity.length === 3 && identity[0] === 'line' && identity.slice(1).every((part) => typeof part === 'string')) {
    return { provider, identity: ['line', identity[1] as string, identity[2] as string], generation, sourceId };
  }
  return null;
}

/**
 * Resident key of a resident schedule: `schedule:<scheduleId>:<epoch>`. The epoch is a counter in memory (AgentScheduleService) that rises when
 * the process of the schedule must be replaced. It is not a ResidentIdentity key: parseResidentKey returns null for it, so the chat rules
 * (reset of a chat, account source, auto-slim, checkpoint) never touch it.
 */
export function scheduleResidentKey(scheduleId: string, epoch: number): string {
  return `schedule:${scheduleId}:${epoch}`;
}

/** Splits a key made by scheduleResidentKey. Returns null for any other key. */
export function parseScheduleResidentKey(key: string): { scheduleId: string; epoch: number } | null {
  const match = /^schedule:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(\d{1,9})$/i.exec(key);
  return match ? { scheduleId: match[1]!, epoch: Number(match[2]) } : null;
}

/** The provider session key of a resident identity, as the pump builds it (Claude, or AGY when given). A LINE chat key has no account. */
export function residentSessionKey<P extends ResidentProvider = 'claude'>(identity: ResidentIdentity, provider: P = 'claude' as P):
  { accountId: null; chatType: null; chatId: null; provider: P; sourceType: 'ui' }
  | { chatType: string; chatId: string; provider: P; sourceType: 'line' } {
  if (identity[0] === 'ui') return { accountId: null, chatType: null, chatId: null, provider, sourceType: 'ui' };
  return { chatType: identity[1], chatId: identity[2], provider, sourceType: 'line' };
}

export interface ResidentPromptInput {
  sourceType: 'line' | 'ui' | 'schedule';
  /** The Skill text. Null: none. Used only when `mcp` is true. */
  skill: string | null;
  /** True when the Agent has the internal MCP. Without it the Skill, output-channel line, history hint and identity block are left out (as in the one-shot prompt). */
  mcp: boolean;
  historyEligible: boolean;
  identity: JobIdentityView | null;
  /** The job prompt with the schedule context, if any. */
  visiblePrompt: string;
  projectFolderSection: string;
  personaSection: string;
  replySection: string;
  attachmentSection: string;
  /** The waiting external sessions of the Primary Admin's direct chat (one turn); empty adds nothing. */
  waitingSessionsSection?: string;
  /** The work note of the chat of a LINE job (one turn); empty adds nothing. */
  chatNotesSection?: string;
  /** The memory, skill index and Dialogue State blocks of a job with a principal (one turn, last section); empty adds nothing. */
  memorySection?: string;
  /** The 發問者 line of a LINE job (Primary Admin or member). Null or absent: none. */
  requesterLine?: string | null;
  /** The 「本輪發話者」 block of a group or room job (speaker-block.ts), built for this run. Null or absent: none. */
  speakerBlock?: string | null;
}

/**
 * Splits the prompt of a resident Claude job.
 * systemPrompt (fixed for the process): skill, output-channel line, history hint, identity block without the asker line,
 * project-folder section, persona section.
 * message (one turn): requester line (LINE jobs), asker line (group and room chats only), job prompt, reply-context section, attachment section, waiting-session section.
 */
export function buildResidentPrompt(input: ResidentPromptInput): { systemPrompt: string; message: string } {
  const head: string[] = [];
  if (input.mcp) {
    head.push(outputChannelLine(input.sourceType));
    if (input.historyEligible) head.push(AGENT_ROOM_HISTORY_HINT);
    const block = input.identity ? formatIdentityBlock(input.identity, { asker: false }) : null;
    if (block) head.push(block);
  }
  const channelAndMore = head.join('\n\n');
  const withSkill = input.mcp ? withMcpSkill(input.skill, channelAndMore) : channelAndMore;
  const tail = `${input.projectFolderSection}${input.personaSection}`;
  const systemPrompt = withSkill ? `${withSkill}${tail}` : tail.replace(/^\n+/, '');
  const askerLine = input.identity ? formatAskerLine(input.identity) : null;
  const turnLines = [input.requesterLine, askerLine, input.speakerBlock].filter((line): line is string => !!line).join('\n');
  const visible = turnLines ? withIdentityBlock(input.visiblePrompt, turnLines) : input.visiblePrompt;
  return { systemPrompt, message: `${visible}${input.replySection}${input.attachmentSection}${input.waitingSessionsSection ?? ''}${input.chatNotesSection ?? ''}${input.memorySection ?? ''}` };
}
