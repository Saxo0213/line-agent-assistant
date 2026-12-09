import {
  ACP_BOT_TOOL_NAMES, GetAcpBotRegistrationInputSchema, REGISTER_ACP_BOT_TOOL_NAME, RegisterAcpBotInputSchema,
  type AcpBotRegistrationOutput, type RegisterAcpBotInput,
} from '@line-agent/contracts';
import { AcpBotRegistryError, McpDomainError, getBotRegistration, registerBotFromMcp } from '@line-agent/database';
import type { Pool } from 'pg';
import { checkAcpBotPaths } from '../../acp-bot/paths.js';
import type { ExternalToolHandler } from './types.js';

interface AcpBotResources { pool: Pool }

/** What stage() gives to run(): the checked input of the tool call. */
type AcpBotPlan =
  | { tool: 'register'; input: RegisterAcpBotInput }
  | { tool: 'get'; botId: string };

const PATH_PROBLEM_MESSAGE = { COMMAND_NOT_FOUND: 'The command is not an existing file.', CWD_NOT_FOUND: 'The cwd is not an existing folder.' } as const;

/**
 * register_acp_bot and get_acp_bot_registration (docs/architecture/acp-bots.md). The caller is the token-less local MCP client (the same local
 * trust as send_to_target); `registered_by` is the fixed text `local-client`. A bot token never includes these tools. The tools never approve a bot.
 */
export const externalAcpBotsHandler: ExternalToolHandler<AcpBotResources, AcpBotPlan> = {
  names: ACP_BOT_TOOL_NAMES,
  prepare: (deps) => ({ pool: deps.options.pool }),
  stageOptions: () => ({}),
  async stage(_deps, ctx) {
    if (ctx.toolName === REGISTER_ACP_BOT_TOOL_NAME) {
      const parsed = RegisterAcpBotInputSchema.safeParse(ctx.rawArgs);
      if (!parsed.success) throw new McpDomainError('INVALID_INPUT', parsed.error.issues[0]?.message ?? 'Invalid arguments.');
      const problem = await checkAcpBotPaths(parsed.data);
      if (problem) throw new McpDomainError('INVALID_INPUT', PATH_PROBLEM_MESSAGE[problem]);
      return { data: { tool: 'register', input: parsed.data }, resultCount: 1 };
    }
    const parsed = GetAcpBotRegistrationInputSchema.safeParse(ctx.rawArgs);
    if (!parsed.success) throw new McpDomainError('INVALID_INPUT', parsed.error.issues[0]?.message ?? 'Invalid arguments.');
    return { data: { tool: 'get', botId: parsed.data.botId }, resultCount: 1 };
  },
  async run(_deps, _ctx, { pool }, plan) {
    if (plan.tool === 'get') {
      const found = await getBotRegistration(pool, plan.botId);
      if (!found) return { kind: 'result', data: { error: 'NOT_FOUND', message: 'No MCP registration has this botId.' }, isError: true };
      const output: AcpBotRegistrationOutput = { botId: found.botId, approval: found.approval, changePending: found.changePending };
      return { kind: 'result', data: output, isError: false };
    }
    const { description, ...content } = plan.input;
    try {
      const result = await registerBotFromMcp(pool, content, description ?? null);
      const output: AcpBotRegistrationOutput = { botId: result.botId, approval: result.approval, changePending: result.changePending };
      return { kind: 'result', data: output, isError: false };
    } catch (error) {
      if (error instanceof AcpBotRegistryError) return { kind: 'result', data: { error: error.code, message: error.message }, isError: true };
      throw error;
    }
  },
};
