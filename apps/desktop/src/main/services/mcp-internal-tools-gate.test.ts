import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { allPermissions, type McpTokenRepository, type MessageRepository } from '@line-agent/database';
import { LINEJS_MCP_TOOLS } from '@line-agent/agent-bridge';
import { McpService } from './mcp-service.js';

// Claude (--permission-mode dontAsk) and Codex (enabled_tools) refuse every tool that is not in LINEJS_MCP_TOOLS.
// This gate lists the tools of every principal kind and fails when the server offers a tool that the list lacks.
describe('internal MCP tools/list stays inside LINEJS_MCP_TOOLS', () => {
  const listed = async (access: Record<string, unknown>) => {
    const tokens = {
      verifyInternalAgentAccess: async () => ({ permissions: allPermissions('ALLOW'), roomHistory: true, lineSend: true, chatFolders: true, forwardToSession: true,
        summaryGuideWrite: true, chatRules: true, chatNotes: true, todoTools: ['todo_list', 'todo_add', 'todo_update'], ...access }),
      recordAudit: async () => undefined,
    } as unknown as McpTokenRepository;
    const stub = {} as never;
    const service = new McpService({ pool: {} as Pool, tokens, messages: {} as MessageRepository, chatResources: stub, lineSend: stub, schedules: stub, chatFolders: stub,
      attachments: stub, summaryGuide: stub, chatNotes: stub, todos: stub, chatRules: stub, externalSessions: stub, tasks: stub });
    const { token } = service.internalCapabilities.mint({ jobId: 'job-1', generation: 1, accountId: 'a', endpointInstance: 'instance' });
    const response = await service.handleInternalJsonRpc(token, 'instance', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await service.shutdown();
    return (response.body as { result: { tools: Array<{ name: string }> } }).result.tools.map((tool) => tool.name);
  };

  it.each([
    ['admin caller, all chat folders', { taskCaller: { kind: 'admin' }, chatFolderScope: 'all' }],
    ['task job caller, own-chat folders', { taskCaller: { kind: 'task', taskId: 't' }, chatFolderScope: 'own_chat' }],
  ])('%s', async (_name, access) => {
    const names = await listed(access);
    expect(names).toEqual(expect.arrayContaining([(access.taskCaller as { kind: string }).kind === 'admin' ? 'task_create' : 'task_stage', 'send_to_target', 'todo_add']));
    expect(names.filter((name) => !(LINEJS_MCP_TOOLS as readonly string[]).includes(name))).toEqual([]);
  });
});
