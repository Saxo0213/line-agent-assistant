import { z } from 'zod';

/** Agent workers (docs/architecture/agent-workers.md): sub-agents of a main Agent job. */
export const AGENT_WORKER_KINDS = ['claude_subagent', 'app_worker'] as const;
export type AgentWorkerKind = (typeof AGENT_WORKER_KINDS)[number];

export const AGENT_WORKER_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted'] as const;
export type AgentWorkerStatus = (typeof AGENT_WORKER_STATUSES)[number];

/** A worker in these statuses counts against the limits. */
export const AGENT_WORKER_OPEN_STATUSES: readonly AgentWorkerStatus[] = ['queued', 'running'];

export const AGENT_WORKER_REPORT_STATES = ['pending', 'sent', 'failed'] as const;
export type AgentWorkerReportState = (typeof AGENT_WORKER_REPORT_STATES)[number];

export const AGENT_WORKER_LIMITS = {
  title: 80,
  task: 4_000,
  /** The most app workers that run at the same time. */
  running: 2,
  /** The most open (queued or running) workers of one chat. */
  openPerChat: 3,
  resultText: 8_000,
} as const;

/** The error code of start_worker when a limit is reached. */
export const AGENT_WORKER_LIMIT_ERROR = 'worker_limit' as const;
export const AGENT_WORKER_ERROR_CODES = [AGENT_WORKER_LIMIT_ERROR, 'not_found'] as const;
export type AgentWorkerErrorCode = (typeof AGENT_WORKER_ERROR_CODES)[number];

export const START_WORKER_TOOL_NAME = 'start_worker' as const;
export const LIST_WORKERS_TOOL_NAME = 'list_workers' as const;
export const STOP_WORKER_TOOL_NAME = 'stop_worker' as const;
export const AGENT_WORKER_TOOL_NAMES = [START_WORKER_TOOL_NAME, LIST_WORKERS_TOOL_NAME, STOP_WORKER_TOOL_NAME] as const;
export type AgentWorkerToolName = (typeof AGENT_WORKER_TOOL_NAMES)[number];
export const isAgentWorkerToolName = (value: unknown): value is AgentWorkerToolName => (AGENT_WORKER_TOOL_NAMES as readonly unknown[]).includes(value);

export const StartWorkerToolInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(AGENT_WORKER_LIMITS.title),
  task: z.string().trim().min(1).max(AGENT_WORKER_LIMITS.task),
});
export const ListWorkersToolInputSchema = z.strictObject({});
export const StopWorkerToolInputSchema = z.strictObject({ workerId: z.uuid() });

export type StartWorkerToolInput = z.infer<typeof StartWorkerToolInputSchema>;
export type ListWorkersToolInput = z.infer<typeof ListWorkersToolInputSchema>;
export type StopWorkerToolInput = z.infer<typeof StopWorkerToolInputSchema>;
