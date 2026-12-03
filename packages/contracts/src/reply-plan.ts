import { z } from 'zod';

/**
 * Reply plan of a direct-chat Agent job. The Agent lists the points of its reply (reply_plan), answers each point as its own LINE
 * message (reply_item) or gives a reason (reply_item_skip). The tools are internal-only (never part of McpToolNameSchema).
 */
export const REPLY_PLAN_TOOL_NAME = 'reply_plan' as const;
export const REPLY_ITEM_TOOL_NAME = 'reply_item' as const;
export const REPLY_ITEM_SKIP_TOOL_NAME = 'reply_item_skip' as const;
export const REPLY_PLAN_TOOL_NAMES = [REPLY_PLAN_TOOL_NAME, REPLY_ITEM_TOOL_NAME, REPLY_ITEM_SKIP_TOOL_NAME] as const;
export type ReplyPlanToolName = (typeof REPLY_PLAN_TOOL_NAMES)[number];
export const isReplyPlanToolName = (name: string): name is ReplyPlanToolName => (REPLY_PLAN_TOOL_NAMES as readonly string[]).includes(name);

export const REPLY_PLAN_LIMITS = { items: 8, itemChars: 80, answerChars: 1000, reasonChars: 200 } as const;

export const ReplyPlanInputSchema = z.strictObject({
  items: z.array(z.string().trim().min(1).max(REPLY_PLAN_LIMITS.itemChars)).min(1).max(REPLY_PLAN_LIMITS.items),
});
export const ReplyItemInputSchema = z.strictObject({
  itemId: z.uuid(),
  text: z.string().trim().min(1).max(REPLY_PLAN_LIMITS.answerChars),
});
export const ReplyItemSkipInputSchema = z.strictObject({
  itemId: z.uuid(),
  reason: z.string().trim().min(1).max(REPLY_PLAN_LIMITS.reasonChars),
});

export const ReplyItemStatusSchema = z.enum(['open', 'answered', 'skipped', 'carried']);
export type ReplyItemStatus = z.infer<typeof ReplyItemStatusSchema>;

export interface ReplyPlanItem {
  itemId: string;
  seq: number;
  text: string;
  status: ReplyItemStatus;
}

/** The real error codes of the reply tools. They are never merged into one code. */
export type ReplyItemErrorCode = 'invalid_argument' | 'job_not_running' | 'item_not_found' | 'item_not_open' | 'send_failed';
