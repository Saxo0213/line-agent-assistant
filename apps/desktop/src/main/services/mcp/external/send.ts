import { LIST_SEND_TARGETS_TOOL_NAME, SEND_TO_TARGET_TOOL_NAME, type McpListSendTargetsOutput } from '@line-agent/contracts';
import { McpDomainError } from '@line-agent/database';
import type { AuthorizeOutcome } from '../../agent-line-send-service.js';
import type { McpServiceOptions } from '../options.js';
import type { ExternalToolContext, ExternalToolHandler } from './types.js';

interface SendResources { handler: NonNullable<McpServiceOptions['lineSend']> }

/** The outcome that authorize() returned. abandon() reads it when the transaction throws after authorize() ran. */
const keptOutcomes = new WeakMap<ExternalToolContext, AuthorizeOutcome>();

export const externalSendHandler: ExternalToolHandler<SendResources, McpListSendTargetsOutput | AuthorizeOutcome> = {
  names: [LIST_SEND_TARGETS_TOOL_NAME, SEND_TO_TARGET_TOOL_NAME],
  prepare(deps) {
    const handler = deps.options.lineSend;
    if (!handler) throw new McpDomainError('SCOPE_DENIED', 'LINE send tools are unavailable.');
    return { handler };
  },
  stageOptions: (ctx) => ctx.requestedAccountId ? { requestedAccountId: ctx.requestedAccountId } : {},
  async stage(_deps, ctx, { handler }, { client, authorizedAccountIds }) {
    if (ctx.toolName === LIST_SEND_TARGETS_TOOL_NAME) {
      const data = await handler.listTargets(client, ctx.rawArgs, authorizedAccountIds);
      return { data, resultCount: data.targets.length };
    }
    const outcome = await handler.authorize(client, { jobId: ctx.requestId, principalId: `local-client:${ctx.requestId}`, rawInput: ctx.rawArgs, accountScope: authorizedAccountIds });
    keptOutcomes.set(ctx, outcome);
    return { data: outcome };
  },
  async abandon(_deps, ctx, { handler }) {
    // The repository can commit the transaction and then throw (CONTROL_CHANGED, or a cancel after the commit). The call never
    // reaches run(), so the rows that run() or the caller would have written are written here.
    const keptOutcome = keptOutcomes.get(ctx);
    if (keptOutcome?.kind === 'rejected') await handler.finishRejected?.(keptOutcome);
    else if (keptOutcome?.kind === 'plan') await handler.abandonPlan?.(keptOutcome.plan, ctx.signal.aborted || ctx.isClosing() ? 'cancelled' : 'refused');
  },
  async run(_deps, ctx, { handler }, staged) {
    let data: unknown;
    if ('targets' in staged) data = staged;
    else if (staged.kind === 'plan') {
      ctx.releaseRequestSlot();
      data = await handler.run(staged.plan, { signal: ctx.signal, isLive: () => !ctx.signal.aborted && !ctx.isClosing() });
    }
    else {
      await handler.finishRejected?.(staged);
      data = staged.output;
    }
    return { kind: 'result', data, isError: false };
  },
};
