import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import type { ConversationKey, McpInternalToolName, McpToolInputUnion, McpToolOutputUnion } from '@line-agent/contracts';
import { McpDomainError } from '@line-agent/database';
import { admitChatResource, chatResourceKey, confirmChatResourceBinding, isChatResourceTool } from './guards/chat-resource-access.js';
import type { ExternalToolContext, ExternalToolDeps, ExternalToolHandler } from './external/types.js';
import type { McpServiceOptions } from './options.js';
import { DISABLED_NOTE_TOOLS, executeArchiveTool } from './tools/archive-read.js';
import { readChatResource } from './tools/chat-resources.js';
import type { InternalStagedToolHandler, InternalToolCall, InternalToolHandler, McpToolDeps } from './tools/types.js';

type AnyInternalHandler = InternalToolHandler | InternalStagedToolHandler<any, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface InternalToolTable {
  find(name: string): AnyInternalHandler | undefined;
}

export function createInternalToolTable(handlers: readonly AnyInternalHandler[]): InternalToolTable {
  const byName = new Map<string, AnyInternalHandler>();
  for (const handler of handlers) {
    for (const name of handler.names) {
      if (byName.has(name)) throw new Error(`Duplicate internal MCP tool handler: ${name}`);
      byName.set(name, handler);
    }
  }
  return { find: (name: string) => byName.get(name) };
}

/** Runs one archive read tool. Order: disabled-tool check, then for chat resources admit, read, confirm binding. */
export async function runArchiveTool(
  deps: Pick<McpServiceOptions, 'messages' | 'chatResources' | 'getLiveLoginBinding'>,
  client: PoolClient,
  authorizedAccountIds: readonly string[],
  tool: McpToolInputUnion,
  conversationScope?: ConversationKey,
  ownLineNamesOnly = false,
  extraConversationScopes: ReadonlyArray<Pick<ConversationKey, 'chatType' | 'chatId'>> = [],
  signal?: AbortSignal,
): Promise<{ output: McpToolOutputUnion; resultCount: number }> {
  if (DISABLED_NOTE_TOOLS.has(tool.name)) throw new McpDomainError('SCOPE_DENIED', 'Chat notes are disabled.');
  if (isChatResourceTool(tool.name)) {
    const key = chatResourceKey(tool);
    const initialBinding = await admitChatResource(deps, client, authorizedAccountIds, key, conversationScope, extraConversationScopes);
    const result = await readChatResource(deps, key, tool, signal);
    await confirmChatResourceBinding(deps, key, initialBinding);
    return result;
  }
  return executeArchiveTool(deps, client, authorizedAccountIds, tool, conversationScope, ownLineNamesOnly, extraConversationScopes, signal);
}

export interface ExternalToolTable {
  find(name: string): ExternalToolHandler<any, any> | undefined; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export function createExternalToolTable(handlers: readonly ExternalToolHandler<any, any>[]): ExternalToolTable { // eslint-disable-line @typescript-eslint/no-explicit-any
  const byName = new Map<string, ExternalToolHandler<any, any>>(); // eslint-disable-line @typescript-eslint/no-explicit-any
  for (const handler of handlers) {
    for (const name of handler.names) {
      if (byName.has(name)) throw new Error(`Duplicate external MCP tool handler: ${name}`);
      byName.set(name, handler);
    }
  }
  return { find: (name: string) => byName.get(name) };
}

/**
 * Runs one external table tool. Order: available, stage in the audited transaction (abandon when it throws, then rethrow), run, response body.
 * It makes no permission decision beyond the handler and writes no audit.
 */
export async function runExternalTool(
  handler: ExternalToolHandler<any, any>, // eslint-disable-line @typescript-eslint/no-explicit-any
  deps: ExternalToolDeps & { rateLimiter: () => boolean },
  input: Omit<ExternalToolContext, 'requestId'>,
  id: unknown,
): Promise<Record<string, unknown>> {
  const resources = handler.prepare(deps);
  const ctx: ExternalToolContext = { ...input, requestId: randomUUID() };
  const staged = await deps.options.tokens.executeLocalClientRead({
    toolName: ctx.toolName, principalId: `local-client:${ctx.requestId}`, ...(ctx.caller ? { caller: ctx.caller } : {}), signal: ctx.signal, ...handler.stageOptions(ctx, resources),
    rateLimiter: deps.rateLimiter,
    execute: ({ client, authorizedAccountIds }) => handler.stage(deps, ctx, resources, { client, authorizedAccountIds }),
  }).catch(async (error: unknown) => {
    await handler.abandon?.(deps, ctx, resources, error);
    throw error;
  });
  const result = await handler.run(deps, ctx, resources, staged);
  if (result.kind === 'rpcError') return { jsonrpc: '2.0', id, error: { code: result.code, message: result.message } };
  return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result.data) }], structuredContent: result.data, isError: result.isError } };
}

/**
 * Runs one staged table tool. Order: prepare (outside the error mapping), the authorization transaction with stage (abandon when it throws, then rethrow), run,
 * the optional final check, then the response. mapError turns a thrown error into an output; the output then goes on to the final check.
 * It makes no permission decision beyond the handler and writes no audit.
 */
export async function runInternalStagedTool(
  handler: InternalStagedToolHandler<any, any>, // eslint-disable-line @typescript-eslint/no-explicit-any
  deps: McpToolDeps,
  call: InternalToolCall,
  finalCheck: (name: McpInternalToolName) => Promise<void>,
): Promise<Record<string, unknown>> {
  let output: unknown;
  const prepared = handler.prepare(deps, call);
  if (!prepared.ok) output = prepared.output;
  else {
    const resources = prepared.resources;
    try {
      const input = handler.stageInput(call, resources);
      const staged = await deps.track(() => deps.options.tokens.executeForInternalAgent({
        context: call.context, signal: call.signal, ...input,
        execute: (tx) => handler.stage(deps, call, resources, tx),
      }), call.signal).catch(async (error: unknown) => {
        await handler.abandon?.(deps, call, resources, error);
        throw error;
      });
      output = await handler.run(deps, call, resources, staged);
    } catch (error) {
      const mapped = handler.mapError?.(error);
      if (mapped === undefined) throw error;
      output = mapped;
    }
  }
  if (handler.finalCheck(call.name)) await finalCheck(call.name as McpInternalToolName);
  return handler.respond(call.name, output);
}

/** Runs one table tool: call, the optional final check, then the response. It makes no permission decision and writes no audit. */
export async function runInternalTool(
  handler: InternalToolHandler,
  deps: McpToolDeps,
  call: InternalToolCall,
  finalCheck: (name: McpInternalToolName) => Promise<void>,
): Promise<Record<string, unknown>> {
  const output = await handler.call(deps, call);
  if (handler.finalCheck(call.name)) await finalCheck(call.name as McpInternalToolName);
  return handler.respond(call.name, output);
}
