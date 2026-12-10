import {
  MCP_ACTIVE_CHATS_DEFAULT_LIMIT,
  McpToolOutputUnionSchema,
  McpToolInputUnionSchema,
  McpToolNameSchema,
  normalizeMcpTimeBound,
  decodeMcpMessageCursor,
  encodeMcpMessageCursor,
  type WorkerBinding,
  type McpMessageRecord,
  type McpServerStatus,
  type McpToolInputUnion,
  type McpToolName,
  type McpToolOutputUnion,
  type McpInternalToolName,
  McpInternalToolNameSchema,
} from '@line-agent/contracts';
import {
  authenticateAcpBotToken,
  findSharedAdminChat,
  McpDomainError,
  type InternalAgentExecutionContext,
  type McpTokenRepository,
  type MessageRepository,
  type TodoRepository,
  type MemoryEmbedder,
} from '@line-agent/database';
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  InternalMcpCapabilityRegistry,
  isInternalMcpToken,
  type InternalMcpObservation,
} from './internal-mcp-capabilities.js';
import type { TrashItem } from './agent-delete-files.js';
import type { McpReplyPlanAccess } from './reply-plan-service.js';
import type { AgentApprovalBroker } from './agent-approval-broker.js';
import type { AttachmentStorageService } from './attachment-storage-service.js';
import type { ChatRulesService } from './chat-rules-service.js';
import type { ChatNotesService } from './chat-notes-service.js';
import type { AgentLineSendHandler } from './agent-line-send-service.js';
import type { ExternalSessionService } from './external-session-service.js';
import type { AgentScheduleService } from './agent-schedule-service.js';
import type { AgentTaskToolStore } from './agent-task-tools.js';
import type { CodexAssistInput } from './codex-assist-service.js';
import type { McpChatResourceReader } from './mcp-chat-resource-reader.js';
import { type MessageAttachmentAccess } from './mcp-attachment-read.js';
import type { SafeDiagnostic } from '@line-agent/contracts';
import { REQUEST_PERMISSION_TOOL_NAME } from './mcp/definitions/index.js';
import { externalToolList, internalToolList } from './mcp/catalog.js';
import { ACP_BOT_TOOLS } from './mcp/definitions/acp-bot.js';

import { McpRequestSlots } from './mcp/request-slots.js';
import { FixedWindowRateLimiter, RATE_LIMIT_WINDOW_MS } from './mcp/rate-limit.js';
import { mapErrorToJsonRpc, negotiateMcpProtocol, parseJsonRpcEnvelope } from './mcp/jsonrpc.js';
import type { McpServiceOptions } from './mcp/options.js';
import { createExternalToolTable, createInternalToolTable, runArchiveTool, runExternalTool, runInternalStagedTool, runInternalTool } from './mcp/dispatcher.js';
import { externalChatNotesHandler } from './mcp/external/chat-notes.js';
import { externalTodoListHandler } from './mcp/external/todo-list.js';
import { externalSendHandler } from './mcp/external/send.js';
import { externalSessionsHandler } from './mcp/external/sessions.js';
import { externalReadMessageAttachmentHandler } from './mcp/external/read-message-attachment.js';
import { externalScheduleHandler } from './mcp/external/schedule.js';
import { externalAcpBotsHandler } from './mcp/external/acp-bots.js';
import type { ExternalToolCaller } from './mcp/external/types.js';
import type { McpToolDeps } from './mcp/tools/types.js';
import { roomHistoryHandler } from './mcp/tools/room-history.js';
import { summaryGuideHandler } from './mcp/tools/summary-guide.js';
import { chatRulesHandler } from './mcp/tools/chat-rules.js';
import { notesHandler } from './mcp/tools/notes.js';
import { todoHandler } from './mcp/tools/todo.js';
import { forwardToSessionHandler } from './mcp/tools/forward-to-session.js';
import { readMessageAttachmentHandler } from './mcp/tools/read-message-attachment.js';
import { codexAssistHandler } from './mcp/tools/codex-assist.js';
import { taskHandler } from './mcp/tools/task.js';
import { deleteFilesHandler } from './mcp/tools/delete-files.js';
import { saveMessageAttachmentHandler } from './mcp/tools/save-message-attachment.js';
import { chatFolderHandler } from './mcp/tools/chat-folder.js';
import { sendHandler } from './mcp/tools/send.js';
import { replyPlanHandler } from './mcp/tools/reply-plan.js';
import { workerHandler } from './mcp/tools/worker.js';
import { mcpExtensionHandler } from './mcp/tools/mcp-extension.js';
import { memoryHandler } from './mcp/tools/memory.js';
import { scheduleHandler } from './mcp/tools/schedule.js';
import { isPlainObject } from './mcp/tools/shared.js';

export { negotiateMcpProtocol } from './mcp/jsonrpc.js';
export type {
  McpSummaryGuideAccess,
  McpChatRulesAccess,
  McpChatNotesAccess,
  McpTodoAccess,
  McpWorkerAccess,
  McpAgentMemoryOptions,
  AgentChatFolderHandler,
  AgentScheduleToolHandler,
  McpServiceOptions,
} from './mcp/options.js';
export { redactMcpSensitiveText, numberMcpTargets } from './mcp/tools/shared.js';

export {
  type McpToolDefinition,
  MCP_TOOL_DEFINITIONS,
  AGENT_ROOM_HISTORY_TOOL_DEFINITION,
  LIST_SEND_TARGETS_TOOL_DEFINITION,
  SEND_TO_TARGET_TOOL_DEFINITION,
  READ_MESSAGE_ATTACHMENT_TOOL_DEFINITION,
  GET_SUMMARY_GUIDE_TOOL_DEFINITION,
  SET_SUMMARY_GUIDE_TOOL_DEFINITION,
  GET_CHAT_RULES_TOOL_DEFINITION,
  SET_CHAT_RULES_TOOL_DEFINITION,
  GET_CHAT_NOTES_TOOL_DEFINITION,
  UPDATE_CHAT_NOTES_TOOL_DEFINITION,
  TODO_LIST_TOOL_DEFINITION,
  TODO_ADD_TOOL_DEFINITION,
  TODO_UPDATE_TOOL_DEFINITION,
  REPLY_PLAN_TOOL_DEFINITION,
  REPLY_ITEM_TOOL_DEFINITION,
  REPLY_ITEM_SKIP_TOOL_DEFINITION,
  START_WORKER_TOOL_DEFINITION,
  LIST_WORKERS_TOOL_DEFINITION,
  STOP_WORKER_TOOL_DEFINITION,
  AGENT_MEMORY_TOOL_DEFINITIONS,
  EXTERNAL_SEND_TO_TARGET_TOOL_DEFINITION,
  WAIT_FOR_ADMIN_REPLY_TOOL_DEFINITION,
  LIST_ADMIN_REPLIES_TOOL_DEFINITION,
  CLOSE_SESSION_TOOL_DEFINITION,
  EXTERNAL_READ_MESSAGE_ATTACHMENT_TOOL_DEFINITION,
  FORWARD_TO_SESSION_TOOL_DEFINITION,
  LIST_SCHEDULES_TOOL_DEFINITION,
  CREATE_SCHEDULE_TOOL_DEFINITION,
  UPDATE_SCHEDULE_TOOL_DEFINITION,
  DELETE_SCHEDULE_TOOL_DEFINITION,
  LIST_CHAT_DOWNLOAD_FOLDERS_TOOL_DEFINITION,
  ADD_CHAT_DOWNLOAD_FOLDER_TOOL_DEFINITION,
  SET_CHAT_DOWNLOAD_FOLDER_DESCRIPTION_TOOL_DEFINITION,
  SET_CHAT_DEFAULT_DOWNLOAD_FOLDER_TOOL_DEFINITION,
  REMOVE_CHAT_DOWNLOAD_FOLDER_TOOL_DEFINITION,
  DELETE_FILES_TOOL_DEFINITION,
  CODEX_ASSIST_TOOL_DEFINITION,
  REQUEST_PERMISSION_TOOL_NAME,
  REQUEST_PERMISSION_TOOL_DEFINITION,
} from './mcp/definitions/index.js';

export const MAX_CONCURRENT_MCP_REQUESTS = 8;
export const DEFAULT_MCP_RATE_LIMIT_PER_MINUTE = 60;

const APPROVAL_UNAVAILABLE = { behavior: 'deny', message: 'Interactive approval is unavailable.' } as const;

export class McpService {
  private readonly slots: McpRequestSlots;
  private readonly rateLimiter: FixedWindowRateLimiter;
  private readonly toolDeps: McpToolDeps;
  private readonly internalTools = createInternalToolTable([
    roomHistoryHandler, summaryGuideHandler, chatRulesHandler, notesHandler, todoHandler,
    forwardToSessionHandler, readMessageAttachmentHandler, codexAssistHandler, taskHandler, deleteFilesHandler, saveMessageAttachmentHandler, chatFolderHandler,
    sendHandler, replyPlanHandler, workerHandler, memoryHandler, scheduleHandler, mcpExtensionHandler,
  ]);
  private readonly externalTools = createExternalToolTable([
    externalChatNotesHandler, externalTodoListHandler, externalSendHandler, externalSessionsHandler, externalReadMessageAttachmentHandler, externalScheduleHandler,
    externalAcpBotsHandler,
  ]);
  readonly internalCapabilities: InternalMcpCapabilityRegistry;

  constructor(private readonly options: McpServiceOptions) {
    this.internalCapabilities = new InternalMcpCapabilityRegistry(options.maxInternalCapabilities, options.onInternalObservation);
    this.slots = new McpRequestSlots(options.maxConcurrentRequests ?? MAX_CONCURRENT_MCP_REQUESTS);
    this.toolDeps = {
      options,
      track: (work, parentSignal) => this.track(work, parentSignal),
      isLive: (capability) => this.internalCapabilities.isLive(capability),
      isClosing: () => this.slots.closing,
    };
    this.rateLimiter = new FixedWindowRateLimiter(options.rateLimitPerMinute ?? DEFAULT_MCP_RATE_LIMIT_PER_MINUTE, RATE_LIMIT_WINDOW_MS);
  }

  private track<T>(work: (signal: AbortSignal, releaseRequestSlot: () => void) => Promise<T>, parentSignal?: AbortSignal): Promise<T> {
    return this.slots.track(work, parentSignal);
  }

  async getStatus(transport: {
    running: boolean;
    endpoint: string | null;
    host: '127.0.0.1';
    port: number | null;
  }): Promise<McpServerStatus> {
    return {
      running: transport.running && !this.slots.closing,
      endpoint: transport.endpoint,
      host: '127.0.0.1',
      port: transport.port,
      inFlightRequests: this.slots.inFlightCount,
      maxConcurrentRequests: this.slots.maxConcurrentRequests,
    };
  }

  async callInternalTool(
    rawToolInput: McpToolInputUnion,
    context: InternalAgentExecutionContext = { sourceType: 'ui' },
    parentSignal?: AbortSignal,
  ): Promise<McpToolOutputUnion> {
    return this.track(async (signal) => {
      const parsed = McpToolInputUnionSchema.safeParse(rawToolInput);
      if (!parsed.success) {
        throw new McpDomainError(
          'INVALID_INPUT',
          parsed.error.issues[0]?.message ?? 'Invalid MCP tool input.',
        );
      }
      const tool = parsed.data;
      const requestedAccountId = tool.arguments.accountId?.trim();
      return this.options.tokens.executeForInternalAgent({
        context,
        toolName: tool.name,
        signal,
        ...(requestedAccountId ? { requestedAccountId } : {}),
        requestedChat: {
          ...(tool.arguments.chatType ? { chatType: tool.arguments.chatType } : {}),
          ...('chatId' in tool.arguments && tool.arguments.chatId ? { chatId: tool.arguments.chatId } : {}),
        },
        execute: async ({ client, authorizedAccountIds, conversationScope, ownLineNamesOnly, extraConversationScopes }) => {
          const { output, resultCount } = await runArchiveTool(this.options, client, authorizedAccountIds, tool, conversationScope, ownLineNamesOnly, extraConversationScopes, signal);
          return { data: output, resultCount };
        },
      });
    }, parentSignal);
  }

  async resolvePromptContext(job: {
    jobId: string;
    sourceType: 'line' | 'ui';
    prompt: string;
  }): Promise<{ enrichedPrompt: string } | null> {
    const trimmed = job.prompt.trim();
    if (!/^\/mcp(?:\s|$)/i.test(trimmed)) return null;

    const context: InternalAgentExecutionContext =
      job.sourceType === 'line'
        ? { sourceType: 'line', jobId: job.jobId }
        : { sourceType: 'ui' };

    const rest = trimmed.replace(/^\/mcp\s*/i, '');
    const match = /^([a-z_]+)(?:\s+([\s\S]*))?$/i.exec(rest);
    const candidateName = match?.[1] ?? 'list_targets';
    const toolNameParsed = McpToolNameSchema.safeParse(candidateName);
    const toolName: McpToolName = toolNameParsed.success ? toolNameParsed.data : 'list_targets';

    // Always verify principal first if toolName or syntax is questionable so unauthorized callers are audited and denied
    let parsedArgs: Record<string, unknown> = {};
    let userInstruction = '';
    const remainder = match?.[2]?.trim() ?? '';
    if (remainder.startsWith('{')) {
      let depth = 0;
      let inString = false;
      let escaped = false;
      let endIdx = -1;
      for (let i = 0; i < remainder.length; i++) {
        const ch = remainder[i]!;
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === '\\' && inString) {
          escaped = true;
          continue;
        }
        if (ch === '"') {
          inString = !inString;
          continue;
        }
        if (!inString) {
          if (ch === '{') depth++;
          else if (ch === '}') {
            depth--;
            if (depth === 0) {
              endIdx = i;
              break;
            }
          }
        }
      }
      if (endIdx !== -1) {
        try {
          parsedArgs = JSON.parse(remainder.slice(0, endIdx + 1)) as Record<string, unknown>;
          userInstruction = remainder.slice(endIdx + 1).trim();
        } catch {
          throw new McpDomainError('INVALID_INPUT', 'Invalid JSON arguments in /mcp command.');
        }
      }
    } else if (remainder) {
      if (toolName === 'list_targets') {
        parsedArgs = { query: remainder };
      } else {
        parsedArgs = { target: remainder };
      }
    }

    const validatedTool = McpToolInputUnionSchema.safeParse({
      name: toolName,
      arguments: parsedArgs,
    });
    if (!validatedTool.success) {
      // Still enforce principal check via executeForInternalAgent before throwing INVALID_INPUT
      await this.options.tokens.executeForInternalAgent({
        context,
        toolName,
        execute: async () => ({ data: null, resultCount: 0 }),
      });
      throw new McpDomainError(
        'INVALID_INPUT',
        validatedTool.error.issues[0]?.message ?? 'Invalid /mcp arguments.',
      );
    }

    const output = await this.callInternalTool(validatedTool.data, context);
    const enrichedPrompt = [
      `[MCP Internal Archive Query Result (${output.toolName})]`,
      JSON.stringify(output, null, 2),
      userInstruction || `Analyze the above ${output.toolName} archive query result.`,
    ].join('\n\n');
    return { enrichedPrompt };
  }

  /**
   * `bearerToken` is the text of an ACP bot token (see acp-bot-token-repository.ts). Without it the call is the token-less local client.
   * A token that is not valid gets HTTP 401. A valid token narrows the call to the account roles and the tools of that token.
   */
  async handleExternalJsonRpc(
    rawPayload: unknown,
    parentSignal?: AbortSignal,
    bearerToken?: string | null,
  ): Promise<{ httpStatus: number; body: Record<string, unknown> | null }> {
    const diagnosticIdentity = { correlationId: crypto.randomUUID() };
    return this.track(async (signal, releaseRequestSlot) => {
      const envelope = parseJsonRpcEnvelope(rawPayload);
      if (!envelope.ok) return envelope.response;
      const rpc = { method: envelope.method, params: envelope.params };
      const id = envelope.id;
      let caller: ExternalToolCaller | undefined;
      if (bearerToken) {
        const identity = await authenticateAcpBotToken(this.options.pool, bearerToken).catch(() => null);
        if (!identity) {
          return { httpStatus: 401, body: { jsonrpc: '2.0', id, error: { code: -32001, message: 'The token is not valid.' } } };
        }
        caller = identity;
      }
      const tokens: Pick<McpTokenRepository, 'executeLocalClientRead'> = caller
        ? { executeLocalClientRead: (args) => this.options.tokens.executeLocalClientRead({ ...args, caller }) }
        : this.options.tokens;

      try {
        if (rpc.method === 'initialize') {
          await tokens.executeLocalClientRead({
            toolName: null,
            signal,
            rateLimiter: () => this.rateLimiter.tryTake(),
            execute: async () => ({ data: true }),
          });
          return {
            httpStatus: 200,
            body: {
              jsonrpc: '2.0',
              id,
              result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: 'line-agent-mcp', version: '1.0.0' },
              },
            },
          };
        }

        if (rpc.method === 'notifications/initialized') {
          await tokens.executeLocalClientRead({
            toolName: null,
            signal,
            rateLimiter: () => this.rateLimiter.tryTake(),
            execute: async () => ({ data: true }),
          });
          return { httpStatus: 202, body: null };
        }

        if (rpc.method === 'ping') {
          await tokens.executeLocalClientRead({
            toolName: null,
            signal,
            rateLimiter: () => this.rateLimiter.tryTake(),
            execute: async () => ({ data: true }),
          });
          return {
            httpStatus: 200,
            body: { jsonrpc: '2.0', id, result: {} },
          };
        }

        if (rpc.method === 'tools/list') {
          const tools = await tokens.executeLocalClientRead({
            toolName: null,
            signal,
            rateLimiter: () => this.rateLimiter.tryTake(),
            execute: async ({ toolScopes }) => ({
              // The ACP bot tools go only to a token whose tool scopes list them (the scope list of the token-less client has none).
              data: [...externalToolList(this.options, toolScopes), ...ACP_BOT_TOOLS.filter((definition) => toolScopes.includes(definition.name))],
            }),
          });
          return {
            httpStatus: 200,
            body: { jsonrpc: '2.0', id, result: { tools } },
          };
        }

        if (rpc.method === 'tools/call') {
          const params =
            rpc.params && typeof rpc.params === 'object' && !Array.isArray(rpc.params)
              ? (rpc.params as { name?: unknown; arguments?: unknown })
              : {};
          const toolNameCheck = McpInternalToolNameSchema.safeParse(params.name);
          if (!toolNameCheck.success) {
            await tokens.executeLocalClientRead({
              toolName: null,
              signal,
              rateLimiter: () => this.rateLimiter.tryTake(),
              execute: async () => ({ data: null }),
            });
            return {
              httpStatus: 400,
              body: {
                jsonrpc: '2.0',
                id,
                error: { code: -32602, message: `Unsupported MCP tool: ${String(params.name)}` },
              },
            };
          }

          const toolName = toolNameCheck.data;
          const rawArgs =
            params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
              ? (params.arguments as Record<string, unknown>)
              : {};
          const requestedAccountId =
            typeof rawArgs.accountId === 'string' && rawArgs.accountId.trim()
              ? rawArgs.accountId.trim()
              : undefined;

          // External table tools: get_chat_notes, todo_list, send, sessions, read_message_attachment, schedules.
          const external = this.externalTools.find(toolName);
          if (external) {
            return {
              httpStatus: 200,
              body: await runExternalTool(
                external,
                { options: this.options, rateLimiter: () => this.rateLimiter.tryTake() },
                { toolName, rawArgs, requestedAccountId, caller, signal, releaseRequestSlot, isClosing: () => this.slots.closing },
                id,
              ),
            };
          }

          // Verify tool and account scope first, then validate arguments and execute
          const output = await tokens.executeLocalClientRead({
            toolName,
            signal,
            ...(requestedAccountId ? { requestedAccountId } : {}),
            rateLimiter: () => this.rateLimiter.tryTake(),
            execute: async ({ client, authorizedAccountIds }) => {
              const parsedInput = McpToolInputUnionSchema.safeParse({
                name: toolName,
                arguments: rawArgs,
              });
              if (!parsedInput.success) {
                throw new McpDomainError(
                  'INVALID_INPUT',
                  parsedInput.error.issues[0]?.message ?? 'Invalid MCP tool arguments.',
                );
              }
              const { output: toolOutput, resultCount } = await runArchiveTool(
                this.options,
                client,
                authorizedAccountIds,
                parsedInput.data,
                undefined,
                false,
                [],
                signal,
              );
              return { data: toolOutput, resultCount };
            },
          });

          return {
            httpStatus: 200,
            body: {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(output) }],
                structuredContent: output,
                isError: false,
              },
            },
          };
        }

        return {
          httpStatus: 404,
          body: {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${rpc.method}` },
          },
        };
      } catch (error) {
        return mapErrorToJsonRpc(id, error, this.options.onDiagnostic, diagnosticIdentity);
      }
    }, parentSignal).catch((error) => mapErrorToJsonRpc(null, error, this.options.onDiagnostic, diagnosticIdentity));
  }

  async handleInternalJsonRpc(
    bearerToken: string | null,
    endpointInstance: string,
    rawPayload: unknown,
    parentSignal?: AbortSignal,
  ): Promise<{ httpStatus: number; body: Record<string, unknown> | null }> {
    const resolved = isInternalMcpToken(bearerToken) ? this.internalCapabilities.resolveToken(bearerToken) : null;
    if (resolved?.kind === 'idle' && resolved.endpointInstance === endpointInstance) {
      return this.handleIdleResidentRequest(resolved.slotKey, rawPayload);
    }
    const capability = resolved?.kind === 'job' ? resolved.capability : null;
    if (!capability || capability.endpointInstance !== endpointInstance) {
      // Audit the rejection without any token bytes, like the external path.
      await this.options.tokens.recordAudit({
        tokenId: null, principalId: 'internal:job:unknown', initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: null,
        accountScopes: [], grantVersion: null, disposition: 'AUTH_INVALID', resultCount: null,
      }).catch(() => undefined);
      return mapErrorToJsonRpc(null, new McpDomainError('AUTH_INVALID', 'Invalid or released MCP capability.'), this.options.onDiagnostic);
    }
    const envelope = parseJsonRpcEnvelope(rawPayload);
    if (!envelope.ok) return envelope.response;
    const rpc = { method: envelope.method, params: envelope.params };
    const id = envelope.id;
    const signal = parentSignal ? AbortSignal.any([parentSignal, capability.controller.signal]) : capability.controller.signal;
    const context = { sourceType: 'job' as const, jobId: capability.jobId, generation: capability.generation, accountId: capability.accountId };
    const verify = () => this.track(() => this.options.tokens.verifyInternalAgentAccess({ context, signal }), signal);
    const finalCheck = async (toolName: McpInternalToolName | null): Promise<void> => {
      if (this.internalCapabilities.isLive(capability) && !signal.aborted) return;
      await this.options.tokens.recordAudit({
        tokenId: null, principalId: 'internal:job:released', initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName,
        accountScopes: capability.accountId === null ? [] : [capability.accountId], grantVersion: null, disposition: 'SCOPE_DENIED', resultCount: null,
      }).catch(() => undefined);
      throw new McpDomainError('SCOPE_DENIED', 'The Agent job is no longer authorized to use LINEJS MCP tools.');
    };
    const trackActivity = rpc.method === 'tools/call';
    if (trackActivity) this.notifyToolActivity(capability.jobId, 1);
    try {
      if (rpc.method === 'initialize') {
        await verify();
        await finalCheck(null);
        this.internalCapabilities.observe(capability, 'initialized');
        const requested = rpc.params && typeof rpc.params === 'object' ? (rpc.params as { protocolVersion?: unknown }).protocolVersion : undefined;
        return { httpStatus: 200, body: { jsonrpc: '2.0', id, result: {
          protocolVersion: negotiateMcpProtocol(requested),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'line-agent-mcp', version: '1.0.0' },
        } } };
      }
      if (rpc.method === 'notifications/initialized') {
        await verify();
        await finalCheck(null);
        this.internalCapabilities.observe(capability, 'initialized');
        return { httpStatus: 202, body: null };
      }
      if (rpc.method === 'ping') {
        await verify();
        await finalCheck(null);
        return { httpStatus: 200, body: { jsonrpc: '2.0', id, result: {} } };
      }
      if (rpc.method === 'tools/list') {
        const verified = await verify();
        await finalCheck(null);
        this.internalCapabilities.observe(capability, 'tools_listed');
        const tools = await internalToolList(this.options, verified, capability);
        this.internalCapabilities.recordToolList(capability, tools);
        return { httpStatus: 200, body: { jsonrpc: '2.0', id, result: { tools } } };
      }
      if (rpc.method === 'tools/call') {
        const params = rpc.params && typeof rpc.params === 'object' && !Array.isArray(rpc.params)
          ? (rpc.params as { name?: unknown; arguments?: unknown }) : {};
        if (params.name === REQUEST_PERMISSION_TOOL_NAME) {
          await verify();
          const approval = capability.approval;
          const broker = this.options.approvalBroker;
          const respond = (decision: unknown) => ({ httpStatus: 200, body: { jsonrpc: '2.0', id, result: {
            content: [{ type: 'text', text: JSON.stringify(decision) }], isError: false,
          } } });
          if (!approval || !broker) {
            await finalCheck(null);
            return respond(APPROVAL_UNAVAILABLE);
          }
          const args = isPlainObject(params.arguments) ? params.arguments : null;
          const toolName = args?.tool_name;
          const toolInput = args?.input;
          if (typeof toolName !== 'string' || toolName.length < 1 || toolName.length > 128 || !isPlainObject(toolInput)
            || (args?.tool_use_id !== undefined && typeof args.tool_use_id !== 'string')) {
            return { httpStatus: 400, body: { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid request_permission arguments.' } } };
          }
          // The wait is bounded by the broker (global and per-job pending limits, policy timeout) and ends when the
          // capability is released or the HTTP request aborts; it does not hold one of the short-request slots.
          const decision = await broker.request({ jobId: capability.jobId, sessionKey: approval.sessionKey,
            workspaceRoot: approval.workspaceRoot, tool: toolName, input: toolInput, signal, ...(approval.mode ? { mode: approval.mode } : {}) });
          await finalCheck(null);
          return respond(decision);
        }
        const rawCallArgs = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>) : {};
        const tableHandler = typeof params.name === 'string' ? this.internalTools.find(params.name) : undefined;
        if (tableHandler) {
          const tableCall = { name: params.name as string, rawArgs: rawCallArgs, context, capability, signal };
          const tableResult = tableHandler.kind === 'staged'
            ? await runInternalStagedTool(tableHandler, this.toolDeps, tableCall, finalCheck)
            : await runInternalTool(tableHandler, this.toolDeps, tableCall, finalCheck);
          return { httpStatus: 200, body: { jsonrpc: '2.0', id, result: tableResult } };
        }
        const toolNameCheck = McpToolNameSchema.safeParse(params.name);
        if (!toolNameCheck.success) {
          await verify();
          return { httpStatus: 400, body: { jsonrpc: '2.0', id, error: { code: -32602, message: `Unsupported MCP tool: ${String(params.name)}` } } };
        }
        const rawArgs = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>) : {};
        const output = await this.callInternalTool(
          { name: toolNameCheck.data, arguments: rawArgs } as McpToolInputUnion,
          context,
          signal,
        );
        await finalCheck(toolNameCheck.data);
        return { httpStatus: 200, body: { jsonrpc: '2.0', id, result: {
          content: [{ type: 'text', text: JSON.stringify(output) }],
          structuredContent: output,
          isError: false,
        } } };
      }
      return { httpStatus: 404, body: { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${rpc.method}` } } };
    } catch (error) {
      return mapErrorToJsonRpc(id, error, this.options.onDiagnostic, { correlationId: crypto.randomUUID(), ...(capability.accountId ? { accountId: capability.accountId } : {}), jobId: capability.jobId });
    } finally {
      if (trackActivity) this.notifyToolActivity(capability.jobId, -1);
    }
  }

  private notifyToolActivity(jobId: string, delta: 1 | -1): void {
    try { this.options.onInternalToolActivity?.(jobId, delta); } catch { /* A callback failure must not change the tool result. */ }
  }

  /** Answers a valid resident token that has no live job. It reads no database and authorizes no tool. */
  private async handleIdleResidentRequest(slotKey: string, rawPayload: unknown): Promise<{ httpStatus: number; body: Record<string, unknown> | null }> {
    const envelope = parseJsonRpcEnvelope(rawPayload);
    if (!envelope.ok) return envelope.response;
    const rpc = { method: envelope.method, params: envelope.params };
    const id = envelope.id;
    if (rpc.method === 'initialize') {
      const requested = rpc.params && typeof rpc.params === 'object' ? (rpc.params as { protocolVersion?: unknown }).protocolVersion : undefined;
      return { httpStatus: 200, body: { jsonrpc: '2.0', id, result: {
        protocolVersion: negotiateMcpProtocol(requested),
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'line-agent-mcp', version: '1.0.0' },
      } } };
    }
    if (rpc.method === 'notifications/initialized') return { httpStatus: 202, body: null };
    if (rpc.method === 'ping') return { httpStatus: 200, body: { jsonrpc: '2.0', id, result: {} } };
    if (rpc.method === 'tools/list') {
      return { httpStatus: 200, body: { jsonrpc: '2.0', id, result: { tools: this.internalCapabilities.idleToolList(slotKey) ?? [] } } };
    }
    if (rpc.method === 'tools/call') {
      const params = rpc.params && typeof rpc.params === 'object' && !Array.isArray(rpc.params) ? (rpc.params as { name?: unknown }) : {};
      const toolName = McpToolNameSchema.safeParse(params.name);
      await this.options.tokens.recordAudit({
        tokenId: null, principalId: 'internal:job:idle', initiator: 'internal_agent', action: 'AUTH_REJECTED',
        toolName: toolName.success ? toolName.data : null,
        accountScopes: [], grantVersion: null, disposition: 'SCOPE_DENIED', resultCount: null,
      }).catch(() => undefined);
      return mapErrorToJsonRpc(id, new McpDomainError('SCOPE_DENIED', 'The Agent job is no longer authorized to use LINEJS MCP tools.'), this.options.onDiagnostic);
    }
    return { httpStatus: 404, body: { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${rpc.method}` } } };
  }

  async shutdown(): Promise<void> {
    this.slots.beginClose();
    this.internalCapabilities.releaseAll();
    await this.slots.abortAndDrain();
    this.rateLimiter.reset();
  }
}
