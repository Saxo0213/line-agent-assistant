import {
  REPLY_PLAN_TOOL_NAME,
  REPLY_ITEM_TOOL_NAME,
  REPLY_PLAN_TOOL_NAMES,
  ReplyPlanInputSchema,
  ReplyItemInputSchema,
  ReplyItemSkipInputSchema,
  type McpInternalToolName,
  type ReplyPlanToolName,
} from '@line-agent/contracts';
import { McpDomainError } from '@line-agent/database';
import type { McpServiceOptions } from '../options.js';
import type { InternalStagedToolHandler } from './types.js';

type ReplyOutput = { data: Record<string, unknown> } | { error: { code: string; message: string } };

type ReplyChat = { accountId: string; chatId: string };

/**
 * reply_plan, reply_item and reply_item_skip. The job (a LINE job in a direct chat, not free mode) is re-checked and audited inside the
 * short authorization transaction, which gives the chat of the job. The plan work and the LINE send run after it commits. A refusal keeps
 * its real code (invalid_argument, job_not_running, item_not_found, item_not_open, send_failed, dropped, not_current_item, plan_closed).
 */
export const replyPlanHandler: InternalStagedToolHandler<NonNullable<McpServiceOptions['replyPlan']>, ReplyChat> = {
  kind: 'staged',
  // The same array that isReplyPlanToolName tests, so the table names equal the predicate set.
  names: REPLY_PLAN_TOOL_NAMES,
  finalCheck: () => false,
  prepare: (deps) => {
    const replies = deps.options.replyPlan;
    if (!replies) throw new McpDomainError('SCOPE_DENIED', 'The reply plan is unavailable.');
    return { ok: true, resources: replies };
  },
  stageInput: ({ name }) => ({ toolName: name as McpInternalToolName }),
  stage: async (_deps, _call, _replies, { ownChat }) => {
    if (!ownChat) throw new McpDomainError('SCOPE_DENIED', 'The reply plan is unavailable.');
    return { data: { accountId: ownChat.accountId, chatId: ownChat.chatId }, resultCount: 0 };
  },
  run: async (_deps, { name, rawArgs, context }, replies, chat): Promise<ReplyOutput> => {
    const toolName = name as ReplyPlanToolName;
    const invalid = (error: { issues: ReadonlyArray<{ message: string }> }) => ({ error: { code: 'invalid_argument', message: error.issues[0]?.message ?? 'Invalid arguments.' } });
    if (toolName === REPLY_PLAN_TOOL_NAME) {
      const parsed = ReplyPlanInputSchema.safeParse(rawArgs);
      if (!parsed.success) return invalid(parsed.error);
      const refusal = replies.planRefusal?.(context.jobId);
      if (refusal) return refusal;
      const items = await replies.plan({ jobId: context.jobId, accountId: chat.accountId, chatId: chat.chatId, items: parsed.data.items });
      return { data: { toolName, items } };
    }
    if (toolName === REPLY_ITEM_TOOL_NAME) {
      const parsed = ReplyItemInputSchema.safeParse(rawArgs);
      if (!parsed.success) return invalid(parsed.error);
      const result = await replies.answer({ jobId: context.jobId, itemId: parsed.data.itemId, text: parsed.data.text,
        ...(parsed.data.initiated ? { initiated: true } : {}), ...(parsed.data.replyTo ? { replyTo: parsed.data.replyTo } : {}) });
      return 'error' in result ? result : { data: { toolName, ...result } };
    }
    const parsed = ReplyItemSkipInputSchema.safeParse(rawArgs);
    if (!parsed.success) return invalid(parsed.error);
    const result = await replies.skip({ jobId: context.jobId, itemId: parsed.data.itemId, reason: parsed.data.reason });
    return 'error' in result ? result : { data: { toolName, ...result } };
  },
  respond: (_name, output) => {
    // Like send_to_target, a send that already committed is reported, not turned into an error by a late release.
    const replied = output as ReplyOutput;
    if ('error' in replied) {
      return { content: [{ type: 'text', text: JSON.stringify({ error: replied.error }) }], isError: true };
    }
    return { content: [{ type: 'text', text: JSON.stringify(replied.data) }], structuredContent: replied.data, isError: false };
  },
};
