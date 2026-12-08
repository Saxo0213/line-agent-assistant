import type { McpInternalToolName } from '@line-agent/contracts';
import type { InternalAgentExecutionContext } from '@line-agent/database';
import type { InternalMcpCapability } from '../../internal-mcp-capabilities.js';
import type { McpServiceOptions } from '../options.js';

export type JobContext = Extract<InternalAgentExecutionContext, { sourceType: 'job' }>;

export type McpTrack = <T>(work: (signal: AbortSignal, releaseRequestSlot: () => void) => Promise<T>, parentSignal?: AbortSignal) => Promise<T>;

export interface McpToolDeps {
  options: McpServiceOptions;
  track: McpTrack;
  isLive(capability: InternalMcpCapability): boolean;
  isClosing(): boolean;
}

export interface InternalToolCall {
  name: string;
  rawArgs: Record<string, unknown>;
  context: JobContext;
  capability: InternalMcpCapability;
  signal: AbortSignal;
}

/** The transaction context that executeForInternalAgent gives to its execute callback. */
export type InternalStageTx = Parameters<Parameters<McpServiceOptions['tokens']['executeForInternalAgent']>[0]['execute']>[0];

/**
 * A handler whose authorization transaction and after-commit work the dispatcher runs (runInternalStagedTool).
 * R: the resources that prepare() captures before the transaction. S: the data that stage() returns to run().
 */
export interface InternalStagedToolHandler<R = unknown, S = unknown> {
  readonly kind: 'staged';
  readonly names: readonly string[];
  /** True: the dispatcher calls finalCheck(name) after the output is known and before respond(). */
  finalCheck(name: string): boolean;
  /** Runs first. Not ok: the output goes to finalCheck and respond, and no transaction runs. It may throw. */
  prepare(deps: McpToolDeps, call: InternalToolCall): { ok: true; resources: R } | { ok: false; output: unknown };
  /** Input of executeForInternalAgent besides context, signal and execute. */
  stageInput(call: InternalToolCall, resources: R): { toolName: McpInternalToolName; requestedAccountId?: string };
  /** Runs inside the authorization transaction. `refused` is audited as AUTH_REJECTED with that disposition. */
  stage(deps: McpToolDeps, call: InternalToolCall, resources: R, tx: InternalStageTx):
    Promise<{ data: S; resultCount?: number; refused?: 'SCOPE_DENIED' | 'PERMISSION_DENIED' | 'INVALID_INPUT' }>;
  /** Runs when the transaction throws. The dispatcher rethrows the error after it. */
  abandon?(deps: McpToolDeps, call: InternalToolCall, resources: R, error: unknown): Promise<void>;
  /** Runs after the transaction commits. It returns the output that respond() gets. */
  run(deps: McpToolDeps, call: InternalToolCall, resources: R, staged: S): Promise<unknown>;
  /** Maps an error of the transaction, abandon or run to an output. Undefined: the dispatcher rethrows. */
  mapError?(error: unknown): unknown | undefined;
  /** Returns the JSON-RPC `result` object (content, structuredContent, isError). */
  respond(name: string, output: unknown): Record<string, unknown>;
}

export interface InternalToolHandler {
  readonly kind?: undefined;
  readonly names: readonly string[];
  /** True: the dispatcher calls finalCheck(name) after call() and before respond(). */
  finalCheck(name: string): boolean;
  call(deps: McpToolDeps, call: InternalToolCall): Promise<unknown>;
  /** Returns the JSON-RPC `result` object (content, structuredContent, isError). */
  respond(name: string, output: unknown): Record<string, unknown>;
}
