import type { AgentRepository, MessageRepository } from '@line-agent/database';
import { AGENT_ROOM_KEY, AGENT_SCHEDULE_QUEUE_KEY, AGENT_TASK_QUEUE_KEY, AGENT_WORKER_QUEUE_KEY } from '@line-agent/contracts';
import type { IpcRequest, IpcResult } from '@line-agent/contracts';
import { AgentAttachmentError } from '../../services/agent-attachments.js';
import type { AgentService } from '../../services/agent-service.js';
import type { AgentWorkerService } from '../../services/agent-worker-service.js';
import type { ConversationService } from '../../services/conversation/conversation-service.js';
import type { HealthService } from '../../services/health-service.js';
import type { createCoalescedSnapshotPublisher } from '../../domain-event-publisher.js';

const JOB_NOT_RETRYABLE = 'AGENT_JOB_NOT_RETRYABLE';
const JOB_NOT_RETRYABLE_MESSAGE = '此任務目前無法重試（可能已取消、已產生輸出，或所屬 Agent 會話已變更）。';

const AGENT_JOBS_REQUEST_TYPE_LIST = [
  'submitAgentRoomPrompt', 'stopAgentRoomJob', 'retryAgentRoomJob', 'getAgentRoomJobEvents',
  'stopJob', 'retryJob', 'newSession', 'getJobEvents', 'searchMessages', 'searchAgentJobs',
] as const;

/** The request types that the agent jobs handler serves. */
export const AGENT_JOBS_REQUEST_TYPES: ReadonlySet<string> = new Set<string>(AGENT_JOBS_REQUEST_TYPE_LIST);

export type AgentJobsRequest = Extract<IpcRequest, { type: typeof AGENT_JOBS_REQUEST_TYPE_LIST[number] }>;

export function isAgentJobsRequest(request: IpcRequest): request is AgentJobsRequest {
  return AGENT_JOBS_REQUEST_TYPES.has(request.type);
}

/** The values that the agent jobs handler reads. */
export interface AgentJobsDispatchDeps {
  /** A getter: the service is set after the facade is built. */
  agentService: () => Pick<AgentService, 'submitFromUi' | 'stopJob' | 'retryJob' | 'getScheduleJobEvents' | 'getJobEvents' | 'getRoomJobEvents' | 'stopChat' | 'resetChat'>;
  /** A getter: the service is set after the facade is built. */
  agentWorkerService: () => Pick<AgentWorkerService, 'stopByJobId' | 'stopChatWorkers'>;
  /** A getter: the publisher is set after the facade is built. */
  publishSnapshot: () => ReturnType<typeof createCoalescedSnapshotPublisher>;
  agents: Pick<AgentRepository, 'getJob'>;
  conversation: Pick<ConversationService, 'stopForJob' | 'closeForCommand' | 'distillRetired'>;
  messages: Pick<MessageRepository, 'searchMessages'>;
  health: Pick<HealthService, 'searchAgentJobs'>;
  accepted: (requestId: string) => IpcResult;
  failure: (requestId: string, code: string, message: string) => IpcResult;
}

/** Serve one agent jobs request. An error goes to the caller, which maps it. */
export async function handleAgentJobsRequest(request: AgentJobsRequest, deps: AgentJobsDispatchDeps): Promise<IpcResult> {
  const { agentService, agentWorkerService, publishSnapshot, agents, conversation, messages, health, accepted, failure } = deps;
  // The shared Agent room is the operator's own: no LINE account, so no canWriteLine / ACTIVE_CONTROL gate.
  if (request.type === 'submitAgentRoomPrompt') {
    let result: Awaited<ReturnType<AgentService['submitFromUi']>>;
    try {
      result = await agentService().submitFromUi({ provider: request.provider, requestId: request.requestId, prompt: request.prompt,
        ...(request.attachments?.length ? { attachments: request.attachments } : {}) });
    } catch (error) {
      // Attachment problems have user-readable zh-TW messages; nothing was stored and no job exists.
      if (error instanceof AgentAttachmentError) return failure(request.requestId, error.code, error.message);
      throw error;
    }
    await publishSnapshot()();
    return { type: request.type, requestId: request.requestId, ok: true, jobId: result.jobId };
  }
  // The Jobs page and the schedule run history address any account-less job by id: a scheduled run lives on its own queue,
  // everything else is a room job. Only the job's stored source type decides; the room's lookups never see schedule jobs.
  // A task run lives on the task queue (its events are read with the key of that queue).
  const accountLessKey = async (jobId: string) => {
    const sourceType = (await agents.getJob(jobId))?.sourceType;
    return sourceType === 'schedule' ? AGENT_SCHEDULE_QUEUE_KEY : sourceType === 'task' ? AGENT_TASK_QUEUE_KEY : sourceType === 'worker' ? AGENT_WORKER_QUEUE_KEY : AGENT_ROOM_KEY;
  };
  if (request.type === 'stopAgentRoomJob') {
    // A worker job (Agent record origin `worker`) stops through the worker cancellation: the row and the job in one transaction, then the process.
    if (!await agentWorkerService().stopByJobId(request.jobId)) await agentService().stopJob(await accountLessKey(request.jobId), request.jobId);
    await publishSnapshot()(); return accepted(request.requestId);
  }
  if (request.type === 'retryAgentRoomJob') {
    if (!await agentService().retryJob(await accountLessKey(request.jobId), request.jobId)) return failure(request.requestId, JOB_NOT_RETRYABLE, JOB_NOT_RETRYABLE_MESSAGE);
    await publishSnapshot()(); return accepted(request.requestId);
  }
  if (request.type === 'getAgentRoomJobEvents') {
    const eventsKey = await accountLessKey(request.jobId);
    const events = eventsKey === AGENT_SCHEDULE_QUEUE_KEY ? await agentService().getScheduleJobEvents(request.jobId)
      : eventsKey === AGENT_TASK_QUEUE_KEY ? await agentService().getJobEvents(AGENT_TASK_QUEUE_KEY, request.jobId)
      : eventsKey === AGENT_WORKER_QUEUE_KEY ? await agentService().getJobEvents(AGENT_WORKER_QUEUE_KEY, request.jobId)
      : await agentService().getRoomJobEvents(request.jobId);
    return { type: request.type, requestId: request.requestId, ok: true, events };
  }
  if (request.type === 'stopJob') {
    // UI stop of a direct chat job is `/stop` for the Session (design 01): pending messages are ignored and the unsent segments are cancelled.
    // One transaction (queue lock, then Session lock) checks the target, cancels the jobs of the chat in the database and changes the Session: the
    // target is right when the job is the active job of the open Session or its Turn is the active Turn (a continuation job counts). The physical
    // stop is for exactly the returned job ids. When the target is not right (a newer Session, a closed Session) the Session stays and only the job stops.
    if (request.chatType === 'direct') {
      const job = await agents.getJob(request.jobId);
      if (job && job.sourceType === 'line' && job.accountId === request.accountId && job.chatId === request.chatId) {
        const stopped = await conversation.stopForJob({ accountId: request.accountId, chatId: request.chatId }, job.jobId, job.turnId ?? null);
        if (stopped) {
          await agentService().stopChat(request, { jobIds: stopped.jobIds, replay: false });
          await publishSnapshot()(); return accepted(request.requestId);
        }
      }
    }
    await agentService().stopJob(request, request.jobId);
    // The open workers of the chat stop with the job, the same as in stopForJob (rows and worker jobs in one transaction, then the processes).
    if (request.chatType === 'direct') await agentWorkerService().stopChatWorkers({ accountId: request.accountId, chatType: 'direct', chatId: request.chatId });
    await publishSnapshot()(); return accepted(request.requestId);
  }
  if (request.type === 'retryJob') {
    if (!await agentService().retryJob(request, request.jobId)) return failure(request.requestId, JOB_NOT_RETRYABLE, JOB_NOT_RETRYABLE_MESSAGE);
    await publishSnapshot()(); return accepted(request.requestId);
  }
  if (request.type === 'newSession') {
    if (request.chatType === 'direct') {
      // The UI "new session" of a direct chat is `/new` (design 13). One transaction (queue lock, then Session lock) cancels the jobs of the chat,
      // closes the Session that is open at lock time and raises the generation. Then the physical stop of exactly the returned jobs, and the
      // distill of the retired generation.
      const outcome = await conversation.closeForCommand({ accountId: request.accountId, chatId: request.chatId }, `ui-new:${request.requestId}`, { ui: true });
      await agentService().resetChat(request, undefined, { jobIds: outcome.jobIds });
      if (outcome.closed) await conversation.distillRetired(outcome.closed);
    } else await agentService().resetChat(request);
    await publishSnapshot()(); return accepted(request.requestId);
  }
  if (request.type === 'getJobEvents') return { type: request.type, requestId: request.requestId, ok: true, events: await agentService().getJobEvents(request, request.jobId) };
  if (request.type === 'searchMessages') {
    const input = request.query;
    const query: Parameters<MessageRepository['searchMessages']>[0] = { limit: input.limit,
      ...(input.key ? { key: input.key } : {}), ...(input.accountId ? { accountId: input.accountId } : {}), ...(input.scope ? { scope: input.scope } : {}),
      ...(input.senderId ? { senderId: input.senderId } : {}), ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.from ? { from: input.from } : {}), ...(input.to ? { to: input.to } : {}),
      ...(input.hasAttachment !== undefined ? { hasAttachment: input.hasAttachment } : {}),
      ...(input.attachmentKind ? { attachmentKind: input.attachmentKind } : {}) };
    return { type: request.type, requestId: request.requestId, ok: true, messages: await messages.searchMessages(query) };
  }
  if (request.type === 'searchAgentJobs') {
    const page = await health.searchAgentJobs(request.query);
    return { type: request.type, requestId: request.requestId, ok: true, ...page };
  }
  // The guard makes this line unreachable.
  throw new Error('Unreachable: unknown agent jobs request type');
}
