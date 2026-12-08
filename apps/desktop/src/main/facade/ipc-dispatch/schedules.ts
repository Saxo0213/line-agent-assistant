import type { IpcRequest, IpcResult } from '@line-agent/contracts';
import type { AgentScheduleService } from '../../services/agent-schedule-service.js';

const SCHEDULE_REQUEST_TYPE_LIST = [
  'listAgentSchedules', 'createAgentSchedule', 'updateAgentSchedule', 'deleteAgentSchedule',
  'listAgentScheduleRuns', 'previewAgentScheduleNewMessages', 'listAgentScheduleTargets',
] as const;

/** The request types that the schedule handler serves. */
export const SCHEDULE_REQUEST_TYPES: ReadonlySet<string> = new Set<string>(SCHEDULE_REQUEST_TYPE_LIST);

export type ScheduleRequest = Extract<IpcRequest, { type: typeof SCHEDULE_REQUEST_TYPE_LIST[number] }>;

export function isScheduleRequest(request: IpcRequest): request is ScheduleRequest {
  return SCHEDULE_REQUEST_TYPES.has(request.type);
}

/** The values that the schedule handler reads. */
export interface ScheduleDispatchDeps {
  agentSchedules: Pick<AgentScheduleService, 'list' | 'create' | 'update' | 'delete' | 'listRuns' | 'previewNewMessages' | 'listTargets'>;
  failure: (requestId: string, code: string, message: string) => IpcResult;
}

/** Serve one schedule request. An error goes to the caller, which maps it. */
export async function handleScheduleRequest(request: ScheduleRequest, deps: ScheduleDispatchDeps): Promise<IpcResult> {
  const { agentSchedules, failure } = deps;
  const requestId = request.requestId;
  if (request.type === 'listAgentSchedules') {
    return { type: request.type, requestId, ok: true, schedules: await agentSchedules.list() };
  }
  if (request.type === 'createAgentSchedule') {
    return { type: request.type, requestId, ok: true, schedule: await agentSchedules.create(request.schedule) };
  }
  if (request.type === 'updateAgentSchedule') {
    return { type: request.type, requestId, ok: true, schedule: await agentSchedules.update(request.scheduleId, request.patch) };
  }
  if (request.type === 'deleteAgentSchedule') {
    if (!await agentSchedules.delete(request.scheduleId)) return failure(requestId, 'SCHEDULE_NOT_FOUND', '找不到這個排程。');
    return { type: request.type, requestId, ok: true };
  }
  if (request.type === 'listAgentScheduleRuns') {
    return { type: request.type, requestId, ok: true, runs: await agentSchedules.listRuns(request.scheduleId, request.limit) };
  }
  if (request.type === 'previewAgentScheduleNewMessages') {
    return { type: request.type, requestId, ok: true, preview: await agentSchedules.previewNewMessages(request.preview) };
  }
  if (request.type === 'listAgentScheduleTargets') {
    return { type: request.type, requestId, ok: true, targets: await agentSchedules.listTargets(request.query || undefined, request.limit, request.purpose) };
  }
  // The guard makes this line unreachable.
  throw new Error('Unreachable: unknown schedule request type');
}
