import type { ConversationKey } from './account.js';

export const LOCAL_AGENT_ROOM_CHAT_ID = '__local_agent_room__';
export const LOCAL_AGENT_ROOM_TITLE = 'Agent 室';

/**
 * Stable key of the one shared Agent room. The room belongs to the operator, not to any LINE account:
 * the renderer uses it as the room identity (selection, per-room provider memory) and Main uses it for
 * UI jobs, which are stored with no account.
 */
export const AGENT_ROOM_ID = 'agent-room';

/** Account-less queue/session key of the shared Agent room (UI jobs and UI sessions). */
export interface AgentRoomKey { accountId: null; chatType: null; chatId: null }
export const AGENT_ROOM_KEY: Readonly<AgentRoomKey> = Object.freeze({ accountId: null, chatType: null, chatId: null });

/**
 * Account-less queue key of scheduled Agent runs (migration 072, source_type 'schedule'). It is NOT the Agent room: schedule jobs
 * never share the room's queue, concurrency slot or provider session. The key exists only in memory; job rows store NULL columns.
 */
export interface AgentScheduleQueueKey { accountId: null; chatType: 'schedule'; chatId: null }
export const AGENT_SCHEDULE_QUEUE_KEY: Readonly<AgentScheduleQueueKey> = Object.freeze({ accountId: null, chatType: 'schedule', chatId: null });

export function isAgentScheduleQueueKey(key: { accountId: string | null; chatType?: string | null }): key is AgentScheduleQueueKey {
  return key.accountId === null && key.chatType === 'schedule';
}

/**
 * Account-less queue key of Agent task runs (migration 126, source_type 'task'). It is not the room and not the schedule queue:
 * a task job has its own queue and its own running slot. The key exists only in memory; job rows store NULL columns.
 */
export interface AgentTaskQueueKey { accountId: null; chatType: 'task'; chatId: null }
export const AGENT_TASK_QUEUE_KEY: Readonly<AgentTaskQueueKey> = Object.freeze({ accountId: null, chatType: 'task', chatId: null });

export function isAgentTaskQueueKey(key: { accountId: string | null; chatType?: string | null }): key is AgentTaskQueueKey {
  return key.accountId === null && key.chatType === 'task';
}

/**
 * Account-less queue key of app worker runs (migration 159, source_type 'worker'). It is not the room, not the schedule queue and not the
 * task queue. The queue allows AGENT_WORKER_LIMITS.running jobs at the same time. The key exists only in memory; job rows store NULL columns.
 */
export interface AgentWorkerQueueKey { accountId: null; chatType: 'worker'; chatId: null }
export const AGENT_WORKER_QUEUE_KEY: Readonly<AgentWorkerQueueKey> = Object.freeze({ accountId: null, chatType: 'worker', chatId: null });

export function isAgentWorkerQueueKey(key: { accountId: string | null; chatType?: string | null }): key is AgentWorkerQueueKey {
  return key.accountId === null && key.chatType === 'worker';
}

export function isAgentRoomKey(key: { accountId: string | null; chatType?: string | null }): key is AgentRoomKey {
  return key.accountId === null && key.chatType !== 'schedule' && key.chatType !== 'task' && key.chatType !== 'worker';
}

export function localAgentRoomKey(accountId: string): ConversationKey {
  return { accountId, chatType: 'direct', chatId: LOCAL_AGENT_ROOM_CHAT_ID };
}

export function isLocalOnlyConversation(key: Pick<ConversationKey, 'chatType' | 'chatId'>): boolean {
  return key.chatType === 'direct' && key.chatId === LOCAL_AGENT_ROOM_CHAT_ID;
}

export const isLocalAgentRoom = isLocalOnlyConversation;
