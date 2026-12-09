import { LIST_SEND_TARGETS_TOOL_NAME, SEND_TO_TARGET_TOOL_NAME, type McpInternalToolName } from '@line-agent/contracts';
import { McpDomainError } from '@line-agent/database';
import type { AuthorizeOutcome } from '../../agent-line-send-service.js';
import type { McpServiceOptions } from '../options.js';
import type { InternalStagedToolHandler } from './types.js';

type SendOutput = { data: unknown } | { error: 'send_not_permitted' };

const notPermitted = { error: 'send_not_permitted' } as const;

interface SendResources {
  handler: NonNullable<McpServiceOptions['lineSend']>;
  /** The outcome that stage() keeps for abandon(). The repository throws after the commit when the request was cancelled meanwhile; the call then never reaches run(). */
  kept: { outcome?: AuthorizeOutcome };
}

type SendStaged = { listed: unknown } | { outcome: AuthorizeOutcome };

/**
 * Agent LINE send tools. The principal is re-resolved and audited inside the short authorization transaction; the
 * LINE effects of send_to_target run after it commits, in the send service's queue. Returns null-free data or an error code.
 */
export const sendHandler: InternalStagedToolHandler<SendResources, SendStaged> = {
  kind: 'staged',
  names: [LIST_SEND_TARGETS_TOOL_NAME, SEND_TO_TARGET_TOOL_NAME],
  finalCheck: (name) => name === LIST_SEND_TARGETS_TOOL_NAME,
  prepare: (deps) => {
    const handler = deps.options.lineSend;
    if (!handler) return { ok: false, output: notPermitted };
    return { ok: true, resources: { handler, kept: {} } };
  },
  stageInput: ({ name }) => ({ toolName: name as McpInternalToolName }),
  stage: async (_deps, { name, rawArgs, capability }, { handler, kept }, { client, principalId, accountScope, ownChat, memberSendScope }) => {
    if (name === LIST_SEND_TARGETS_TOOL_NAME) {
      const output = await handler.listTargets(client, rawArgs, accountScope);
      return { data: { listed: output }, resultCount: output.targets.length };
    }
    const authorized = await handler.authorize(client, { jobId: capability.jobId, principalId, rawInput: rawArgs,
      ...(accountScope !== undefined ? { accountScope } : {}),
      // The chat and the member scope come from the job row (the repository), never from the tool arguments.
      ...(memberSendScope ? { memberSendScope, ...(ownChat ? { ownChat } : {}) } : {}) });
    kept.outcome = authorized;
    const count = authorized.kind === 'plan' ? authorized.plan.items.length : authorized.output.results.length;
    return { data: { outcome: authorized }, resultCount: count };
  },
  abandon: async (deps, { signal }, { handler, kept }) => {
    if (kept.outcome?.kind === 'rejected') await handler.finishRejected?.(kept.outcome);
    else if (kept.outcome?.kind === 'plan') await handler.abandonPlan?.(kept.outcome.plan, signal.aborted || deps.isClosing() ? 'cancelled' : 'refused');
  },
  run: async (deps, { capability, signal }, { handler }, staged) => {
    if ('listed' in staged) return { data: staged.listed };
    const outcome = staged.outcome;
    if (outcome.kind === 'rejected') {
      await handler.finishRejected?.(outcome);
      return { data: outcome.output };
    }
    return { data: await handler.run(outcome.plan, { signal, isLive: () => deps.isLive(capability) }) };
  },
  mapError: (error) => {
    if (error instanceof McpDomainError && (error.code === 'PERMISSION_DENIED' || error.code === 'SCOPE_DENIED')) return notPermitted;
    return undefined;
  },
  respond: (_name, output) => {
    const sent = output as SendOutput;
    if ('error' in sent) {
      return { content: [{ type: 'text', text: JSON.stringify({ error: { code: sent.error } }) }], isError: true };
    }
    return { content: [{ type: 'text', text: JSON.stringify(sent.data) }], structuredContent: sent.data, isError: false };
  },
};
