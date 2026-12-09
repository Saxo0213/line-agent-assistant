import { z } from 'zod';

/**
 * Member grants of a community (Square) chat (docs/architecture/agent-community-receive.md, C2).
 * The grants are set in the App only. A member MID is a Square member MID (p...), never a Talk MID.
 */
export const COMMUNITY_CHAT_ID = /^m[0-9a-f]{32}$/;
export const COMMUNITY_MEMBER_MID = /^p[0-9a-f]{32}$/;

export const CommunityMemberRoleSchema = z.enum(['MEMBER', 'PRIMARY_ADMIN']);
export type CommunityMemberRoleDto = z.infer<typeof CommunityMemberRoleSchema>;
/** The one level of a member grant: the capability of a group whitelist grant of scope CHAT. */
export const CommunityGrantLevelSchema = z.enum(['AGENT_USE']);
export type CommunityGrantLevelDto = z.infer<typeof CommunityGrantLevelSchema>;
export const CommunityGrantStatusSchema = z.enum(['ACTIVE', 'REVOKED']);
export type CommunityGrantStatusDto = z.infer<typeof CommunityGrantStatusSchema>;

export const CommunityMemberGrantSchema = z.strictObject({
  role: CommunityMemberRoleSchema,
  level: CommunityGrantLevelSchema,
  status: CommunityGrantStatusSchema,
  version: z.number().int().positive(),
  updatedAt: z.string().min(1),
});
export type CommunityMemberGrantDto = z.infer<typeof CommunityMemberGrantSchema>;

export const CommunityMemberSchema = z.strictObject({
  memberMid: z.string().regex(COMMUNITY_MEMBER_MID),
  nickname: z.string().nullable(),
  grant: CommunityMemberGrantSchema.nullable(),
});
export type CommunityMemberDto = z.infer<typeof CommunityMemberSchema>;

export const ListCommunityMembersRequestSchema = z.strictObject({ accountId: z.string().min(1), chatId: z.string().regex(COMMUNITY_CHAT_ID) });
export const ListCommunityMembersResultSchema = z.strictObject({ squareMid: z.string().regex(/^s[0-9a-f]{32}$/), members: z.array(CommunityMemberSchema) });

export const SetCommunityMemberGrantRequestSchema = z.strictObject({
  accountId: z.string().min(1),
  chatId: z.string().regex(COMMUNITY_CHAT_ID),
  memberMid: z.string().regex(COMMUNITY_MEMBER_MID),
  role: CommunityMemberRoleSchema,
  level: CommunityGrantLevelSchema,
  status: CommunityGrantStatusSchema,
});
export const SetCommunityMemberGrantResultSchema = z.strictObject({ grant: CommunityMemberGrantSchema });
