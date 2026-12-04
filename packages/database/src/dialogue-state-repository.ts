import { AGENT_MEMORY_LIMITS, type DialogueStateFields } from '@line-agent/contracts';
import type { Pool, PoolClient } from 'pg';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/** The merged interactionState is longer than the limit. Nothing was written. */
export class DialogueStateTooLargeError extends Error {
  constructor() {
    super('interactionState is too large.');
    this.name = 'DialogueStateTooLargeError';
  }
}

export type InteractionValue = string | number | boolean;

/** The Dialogue State of one Session (migration 150). A Session without a row has the empty state. */
export interface DialogueState {
  sessionId: string;
  currentTopic: string | null;
  activeIntent: string | null;
  pendingIntents: string[];
  conversationGoal: string | null;
  userContext: string | null;
  unresolvedQuestions: string[];
  confirmedFacts: string[];
  recentContext: string | null;
  interactionState: Record<string, InteractionValue>;
  updatedAt: Date | null;
}

export type DialogueStateField = keyof DialogueStateFields;

export interface DialogueStateUpdate {
  state: DialogueState;
  /** The names of the fields that the call changed. */
  changed: DialogueStateField[];
  topicChanged: boolean;
  intentChanged: boolean;
}

interface StateRow {
  session_id: string; current_topic: string | null; active_intent: string | null; pending_intents: string[]; conversation_goal: string | null;
  user_context: string | null; unresolved_questions: string[]; confirmed_facts: string[]; recent_context: string | null;
  interaction_state: Record<string, InteractionValue>; updated_at: Date;
}

const COLUMNS = 'session_id, current_topic, active_intent, pending_intents, conversation_goal, user_context, unresolved_questions, confirmed_facts, recent_context, interaction_state, updated_at';
/** The list of confirmed facts keeps the newest entries when a call sends more than this number. */
export const MAX_CONFIRMED_FACTS = 20;

export const emptyDialogueState = (sessionId: string): DialogueState => ({
  sessionId, currentTopic: null, activeIntent: null, pendingIntents: [], conversationGoal: null, userContext: null, unresolvedQuestions: [],
  confirmedFacts: [], recentContext: null, interactionState: {}, updatedAt: null,
});

const toState = (row: StateRow): DialogueState => ({
  sessionId: row.session_id, currentTopic: row.current_topic, activeIntent: row.active_intent, pendingIntents: row.pending_intents,
  conversationGoal: row.conversation_goal, userContext: row.user_context, unresolvedQuestions: row.unresolved_questions,
  confirmedFacts: row.confirmed_facts, recentContext: row.recent_context, interactionState: row.interaction_state, updatedAt: row.updated_at,
});

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((item, index) => item === b[index]);

/**
 * Merge rules (pure). A field that is not in `fields` stays. A string field with a value replaces the old value; null clears it.
 * A list field replaces the whole list (the Agent sends the full list); a list of confirmedFacts keeps the newest MAX_CONFIRMED_FACTS entries
 * and removes repeated entries. interactionState merges key by key: a key with a value is set, a key with null is removed.
 */
export function mergeDialogueState(current: DialogueState, fields: DialogueStateFields): { next: DialogueState; changed: DialogueStateField[] } {
  const next: DialogueState = { ...current, pendingIntents: [...current.pendingIntents], unresolvedQuestions: [...current.unresolvedQuestions],
    confirmedFacts: [...current.confirmedFacts], interactionState: { ...current.interactionState } };
  const changed: DialogueStateField[] = [];
  const setText = (field: 'currentTopic' | 'activeIntent' | 'conversationGoal' | 'userContext' | 'recentContext'): void => {
    const value = fields[field];
    if (value === undefined || value === next[field]) return;
    next[field] = value;
    changed.push(field);
  };
  setText('currentTopic'); setText('activeIntent'); setText('conversationGoal'); setText('userContext'); setText('recentContext');
  const setList = (field: 'pendingIntents' | 'unresolvedQuestions' | 'confirmedFacts', unique: boolean): void => {
    const given = fields[field];
    if (given === undefined) return;
    let list = unique ? [...new Set(given)] : [...given];
    if (field === 'confirmedFacts') list = list.slice(-MAX_CONFIRMED_FACTS);
    if (sameList(list, next[field])) return;
    next[field] = list;
    changed.push(field);
  };
  setList('pendingIntents', false); setList('unresolvedQuestions', false); setList('confirmedFacts', true);
  if (fields.interactionState !== undefined) {
    const before = JSON.stringify(next.interactionState);
    for (const [key, value] of Object.entries(fields.interactionState)) {
      if (value === null) delete next.interactionState[key];
      else next.interactionState[key] = value;
    }
    if (JSON.stringify(next.interactionState) !== before) changed.push('interactionState');
  }
  return { next, changed };
}

export class DialogueStateRepository {
  /** A Pool, or a PoolClient that already runs a transaction. */
  constructor(private readonly pool: Queryable) {}

  /** The state of the Session, or the empty state when the Session has no row yet. */
  async get(sessionId: string, db: Queryable = this.pool): Promise<DialogueState> {
    const row = (await db.query<StateRow>(`SELECT ${COLUMNS} FROM conversation_states WHERE session_id = $1`, [sessionId])).rows[0];
    return row ? toState(row) : emptyDialogueState(sessionId);
  }

  /**
   * Applies fields to the state of the Session by mergeDialogueState. Creates the row when it does not exist. The Session row must exist.
   * A call that changes nothing writes nothing. Run it in a transaction (a PoolClient) so the read and the write do not race.
   */
  async update(sessionId: string, fields: DialogueStateFields, db: Queryable = this.pool): Promise<DialogueStateUpdate> {
    await db.query('INSERT INTO conversation_states (session_id) VALUES ($1) ON CONFLICT (session_id) DO NOTHING', [sessionId]);
    const row = (await db.query<StateRow>(`SELECT ${COLUMNS} FROM conversation_states WHERE session_id = $1 FOR UPDATE`, [sessionId])).rows[0]!;
    const current = toState(row);
    const { next, changed } = mergeDialogueState(current, fields);
    if (JSON.stringify(next.interactionState).length > AGENT_MEMORY_LIMITS.interactionStateBytes) throw new DialogueStateTooLargeError();
    if (changed.length === 0) return { state: current, changed, topicChanged: false, intentChanged: false };
    const saved = (await db.query<StateRow>(
      `UPDATE conversation_states
          SET current_topic = $2, active_intent = $3, pending_intents = $4::jsonb, conversation_goal = $5, user_context = $6,
              unresolved_questions = $7::jsonb, confirmed_facts = $8::jsonb, recent_context = $9, interaction_state = $10::jsonb, updated_at = now()
        WHERE session_id = $1 RETURNING ${COLUMNS}`,
      [sessionId, next.currentTopic, next.activeIntent, JSON.stringify(next.pendingIntents), next.conversationGoal, next.userContext,
        JSON.stringify(next.unresolvedQuestions), JSON.stringify(next.confirmedFacts), next.recentContext, JSON.stringify(next.interactionState)])).rows[0]!;
    return { state: toState(saved), changed, topicChanged: changed.includes('currentTopic'), intentChanged: changed.includes('activeIntent') };
  }

  /** Removes the state of the Session (the Session close of a later step may call it). */
  async clear(sessionId: string, db: Queryable = this.pool): Promise<void> {
    await db.query('DELETE FROM conversation_states WHERE session_id = $1', [sessionId]);
  }
}
