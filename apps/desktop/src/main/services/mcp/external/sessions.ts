import { EXTERNAL_SESSION_TOOL_NAMES } from '@line-agent/contracts';
import { McpDomainError } from '@line-agent/database';
import type { ExternalSessionPlan } from '../../external-session-service.js';
import type { McpServiceOptions } from '../options.js';
import type { ExternalToolHandler } from './types.js';

interface SessionResources { sessions: NonNullable<McpServiceOptions['externalSessions']> }

/** Session tools (docs/design/external-session-reply.md). The short part runs in the audited transaction; a long wait runs after it. */
export const externalSessionsHandler: ExternalToolHandler<SessionResources, ExternalSessionPlan> = {
  names: EXTERNAL_SESSION_TOOL_NAMES,
  prepare(deps) {
    const sessions = deps.options.externalSessions;
    if (!sessions) throw new McpDomainError('SCOPE_DENIED', 'Session tools are unavailable.');
    return { sessions };
  },
  stageOptions: () => ({}),
  async stage(_deps, ctx, { sessions }, { client, authorizedAccountIds }) {
    const plan = await sessions.authorize(client, { toolName: ctx.toolName as (typeof EXTERNAL_SESSION_TOOL_NAMES)[number], rawInput: ctx.rawArgs, accountScope: authorizedAccountIds });
    return { data: plan, resultCount: plan.kind === 'done' ? plan.resultCount : 0 };
  },
  async run(_deps, ctx, { sessions }, staged) {
    let data: unknown;
    if (staged.kind === 'wait') {
      // The wait holds no request slot and no database connection.
      ctx.releaseRequestSlot();
      data = await sessions.run(staged, { signal: ctx.signal });
    } else data = staged.output;
    const isError = !!data && typeof data === 'object' && 'error' in data;
    return { kind: 'result', data, isError };
  },
};
