import { describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { AGENT_MEMORY_TOOL_NAMES } from '@line-agent/contracts';
import { allPermissions, McpDomainError, type McpTokenRepository, type MessageRepository } from '@line-agent/database';
import { AGENT_MEMORY_TOOL_DEFINITIONS, McpService, type McpAgentMemoryOptions } from './mcp-service.js';

const actor = { principalId: 'acc-a:mid-x', accountId: 'acc-a', jobId: 'job-a', turnId: null };

function createService(options: { memoryTools: boolean; agentMemory?: McpAgentMemoryOptions; refuse?: boolean }) {
  const calls: string[] = [];
  const tokens = {
    verifyInternalAgentAccess: async () => ({ permissions: allPermissions('ALLOW'), roomHistory: false, lineSend: false, memoryTools: options.memoryTools }),
    verifyInternalAgent: async () => allPermissions('ALLOW'),
    executeForInternalAgent: async (input: { toolName: string; execute(context: unknown): Promise<{ data: unknown }> }) => {
      calls.push(input.toolName);
      if (options.refuse) throw new McpDomainError('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
      return (await input.execute({ client: { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as PoolClient, principalId: 'internal:x',
        authorizedAccountIds: ['acc-a'], ownLineNamesOnly: false, memoryActor: actor })).data;
    },
    recordAudit: async () => undefined,
  } as unknown as McpTokenRepository;
  const service = new McpService({ pool: {} as Pool, tokens, messages: {} as MessageRepository, ...(options.agentMemory === undefined ? {} : { agentMemory: options.agentMemory }) });
  const { token } = service.internalCapabilities.mint({ jobId: 'job-a', generation: 1, accountId: 'acc-a', endpointInstance: 'endpoint' });
  return { service, token, calls };
}

const rpc = (service: McpService, token: string, method: string, params?: unknown) =>
  service.handleInternalJsonRpc(token, 'endpoint', { jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) } as never);

describe('MCP memory, skill and dialogue state tools', () => {
  it('defines every tool name of the contract once', () => {
    expect(AGENT_MEMORY_TOOL_DEFINITIONS.map((tool) => tool.name)).toEqual([...AGENT_MEMORY_TOOL_NAMES]);
    for (const tool of AGENT_MEMORY_TOOL_DEFINITIONS) {
      expect(JSON.stringify(tool.inputSchema)).not.toMatch(/principal|owner/i);
    }
  });

  it('lists the tools only for a job that has a principal and only when the option is not false', async () => {
    const names = async (service: McpService, token: string) => ((await rpc(service, token, 'tools/list')).body as any).result.tools.map((tool: { name: string }) => tool.name) as string[];
    const withPrincipal = createService({ memoryTools: true });
    expect(await names(withPrincipal.service, withPrincipal.token)).toEqual(expect.arrayContaining([...AGENT_MEMORY_TOOL_NAMES]));
    const without = createService({ memoryTools: false });
    expect((await names(without.service, without.token)).filter((name) => (AGENT_MEMORY_TOOL_NAMES as readonly string[]).includes(name))).toEqual([]);
    const off = createService({ memoryTools: true, agentMemory: false });
    expect((await names(off.service, off.token)).filter((name) => (AGENT_MEMORY_TOOL_NAMES as readonly string[]).includes(name))).toEqual([]);
  });

  it('returns an invalid_argument error result and keeps the owner out of the input', async () => {
    const { service, token, calls } = createService({ memoryTools: true });
    const response = await rpc(service, token, 'tools/call', { name: 'save_memory', arguments: { text: 'x', principalId: 'someone-else' } });
    const result = (response.body as any).result;
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error.code).toBe('invalid_argument');
    expect(calls).toEqual(['save_memory']);
    await service.shutdown();
  });

  it('checkpoint_session takes no argument, is described in the words of CliTalkAgent, and sets the flag through the app callback for the job that calls it', async () => {
    const definition = AGENT_MEMORY_TOOL_DEFINITIONS.find((tool) => tool.name === 'checkpoint_session')!;
    expect(definition.inputSchema).toEqual({ type: 'object', additionalProperties: false, properties: {} });
    expect(definition.description).toContain('任務段落');
    expect(definition.description).toContain('Auto-Slim');
    const asked: string[] = [];
    const { service, token, calls } = createService({ memoryTools: true, agentMemory: { checkpoint: async (jobId) => { asked.push(jobId); return { ok: true }; } } });
    const response = await rpc(service, token, 'tools/call', { name: 'checkpoint_session', arguments: {} });
    const result = (response.body as any).result;
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({ toolName: 'checkpoint_session', requested: true });
    // The caller is the job that the gate resolved, never a tool input.
    expect(asked).toEqual(['job-a']);
    expect(calls).toEqual(['checkpoint_session']);
    await service.shutdown();
  });

  it('checkpoint_session returns the real refusal code of the guard, and refuses when the app has no callback', async () => {
    const codes = ['no_resident', 'too_few_turns', 'cooldown'] as const;
    for (const code of codes) {
      const { service, token } = createService({ memoryTools: true, agentMemory: { checkpoint: async () => ({ ok: false, code, message: `guard ${code}` }) } });
      const result = ((await rpc(service, token, 'tools/call', { name: 'checkpoint_session', arguments: {} })).body as any).result;
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text).error).toEqual({ code, message: `guard ${code}` });
      await service.shutdown();
    }
    const none = createService({ memoryTools: true });
    const result = ((await rpc(none.service, none.token, 'tools/call', { name: 'checkpoint_session', arguments: {} })).body as any).result;
    expect(JSON.parse(result.content[0].text).error.code).toBe('no_resident');
    await none.service.shutdown();
  });

  it('turns a refusal of the gate into a JSON-RPC error and never runs the tool', async () => {
    const { service, token, calls } = createService({ memoryTools: false, refuse: true });
    const response = await rpc(service, token, 'tools/call', { name: 'manage_skill', arguments: { action: 'list' } });
    expect((response.body as any).error).toBeTruthy();
    expect((response.body as any).result).toBeUndefined();
    expect(calls).toEqual(['manage_skill']);
    await service.shutdown();
  });
});
