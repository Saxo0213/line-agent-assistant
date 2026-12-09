import type { PoolClient } from 'pg';
import type { McpInternalToolName } from '@line-agent/contracts';
import type { McpServiceOptions } from '../options.js';

/** What an external handler reads from the service. It is a subset of McpToolDeps, so shared helpers accept it. */
export interface ExternalToolDeps {
  options: McpServiceOptions;
}

/** The identity that the HTTP layer verified from the bearer token of an ACP bot process. */
export interface ExternalToolCaller {
  tokenId: string;
  principalId: string;
  accountScopes: readonly string[];
  toolScopes: readonly string[];
}

export interface ExternalToolContext {
  toolName: McpInternalToolName;
  rawArgs: Record<string, unknown>;
  requestedAccountId: string | undefined;
  /** One id for the request. The audit principal is `local-client:${requestId}`. */
  requestId: string;
  /** The verified identity of an ACP bot token. Absent for the token-less local client. */
  caller?: ExternalToolCaller | undefined;
  signal: AbortSignal;
  releaseRequestSlot(): void;
  isClosing(): boolean;
}

export type ExternalToolResult =
  | { kind: 'result'; data: unknown; isError: boolean }
  | { kind: 'rpcError'; code: number; message: string };

/** R: the resources that prepare() captured before the transaction. S: the data that stage() returns to run(). */
export interface ExternalToolHandler<R = unknown, S = unknown> {
  readonly names: readonly string[];
  /** Runs first, before the request id and the audited transaction. It throws SCOPE_DENIED when the tool is unavailable. It returns the resources that the later steps use. */
  prepare(deps: ExternalToolDeps): R;
  /** Extra input of executeLocalClientRead. The dispatcher adds toolName, principalId, signal and the rate limiter. */
  stageOptions(ctx: ExternalToolContext, resources: R): { requestedAccountId?: string };
  /** Runs inside the audited transaction. */
  stage(deps: ExternalToolDeps, ctx: ExternalToolContext, resources: R, tx: { client: PoolClient; authorizedAccountIds: string[] }): Promise<{ data: S; resultCount?: number }>;
  /** Runs when the transaction throws. The dispatcher rethrows the error after it. */
  abandon?(deps: ExternalToolDeps, ctx: ExternalToolContext, resources: R, error: unknown): Promise<void>;
  /** Runs after the transaction. It may call ctx.releaseRequestSlot(). */
  run(deps: ExternalToolDeps, ctx: ExternalToolContext, resources: R, staged: S): Promise<ExternalToolResult>;
}
