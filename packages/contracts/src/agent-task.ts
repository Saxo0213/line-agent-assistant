// Portions ported from Orca (https://github.com/stablyai/orca), commit 3d92f957, MIT License, Copyright (c) 2026 Lovecast Inc.

/** Agent task: what the Agent is doing and what it needs from the admin. */

/** Waiting: the work waits on something outside the Agent and the admin; needs_you waits on the admin. */
export const AGENT_TASK_STATUSES = ['planned', 'working', 'waiting', 'needs_you', 'done', 'canceled'] as const;
export type AgentTaskStatus = (typeof AGENT_TASK_STATUSES)[number];

export const AGENT_TASK_OPEN_STATUSES: readonly AgentTaskStatus[] = ['planned', 'working', 'waiting', 'needs_you'];

export function isOpenAgentTaskStatus(status: AgentTaskStatus): boolean {
  return AGENT_TASK_OPEN_STATUSES.includes(status);
}

/** Refused writes, by code. */
export const AGENT_TASK_ERROR_CODES = [
  'not_found',
  'item_closed',
  'not_owner',
  'items_read_only',
  'items_unavailable',
  'item_changed',
  'question_closed'
] as const;
export type AgentTaskErrorCode = (typeof AGENT_TASK_ERROR_CODES)[number] | 'invalid_argument';

/** Longer text is refused. */
export const AGENT_TASK_LIMITS = {
  title: 200,
  description: 20_000,
  doneMeans: 2_000,
  text: 8_000,
  /** What a waiting task waits on: one line. */
  wait: 200,
  /** A sanity bound, not a budget. */
  links: 1_000,
  listPage: 50,
  /** Also the most tasks one list read names by id. */
  listPageMax: 100,
  eventsPage: 50
} as const;

export type AgentTaskPersonCandidate = { mid: string; name: string };

export type AgentTaskPersonMatch =
  | { ok: true; person: AgentTaskPersonCandidate }
  | { ok: false; reason: 'not_found' | 'not_unique'; candidates: AgentTaskPersonCandidate[] };

/**
 * Name to one person: the one exact (case-insensitive) match, or a refusal with the candidates.
 * With no exact match, the candidates are all of the given list. At most 10 candidates are returned.
 */
export function matchAgentTaskPersonByName(written: string, found: readonly AgentTaskPersonCandidate[]): AgentTaskPersonMatch {
  const query = written.replace(/^@/, '').trim();
  const exact = found.filter((person) => person.name.toLowerCase() === query.toLowerCase());
  const [only] = exact;
  if (only && exact.length === 1) {
    return { ok: true, person: only };
  }
  const candidates = (exact.length > 0 ? exact : found).slice(0, 10);
  return { ok: false, reason: candidates.length === 0 ? 'not_found' : 'not_unique', candidates: [...candidates] };
}
