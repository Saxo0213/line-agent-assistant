import { ListCommunityMembersRequestSchema, SetCommunityMemberGrantRequestSchema, type IpcRequest, type IpcResult } from '@line-agent/contracts';
import { CommunityGrantError, type CommunityMemberGrant, type CommunityMemberGrantRepository } from '@line-agent/database';

const COMMUNITY_GRANT_REQUEST_TYPE_LIST = ['listCommunityMembers', 'setCommunityMemberGrant'] as const;

/** The request types that the community grant handler serves. */
export const COMMUNITY_GRANT_REQUEST_TYPES: ReadonlySet<string> = new Set<string>(COMMUNITY_GRANT_REQUEST_TYPE_LIST);

export type CommunityGrantRequest = Extract<IpcRequest, { type: typeof COMMUNITY_GRANT_REQUEST_TYPE_LIST[number] }>;

export function isCommunityGrantRequest(request: IpcRequest): request is CommunityGrantRequest {
  return COMMUNITY_GRANT_REQUEST_TYPES.has(request.type);
}

/** The values that the community grant handler reads. */
export interface CommunityGrantDispatchDeps {
  communityGrants: Pick<CommunityMemberGrantRepository, 'listMembers' | 'setGrant'>;
  failure: (requestId: string, code: string, message: string) => IpcResult;
}

const ERROR_MESSAGES: Readonly<Record<CommunityGrantError['code'], string>> = {
  INVALID_INPUT: '社群成員授權內容不正確。',
  NOT_AGENT_ACCOUNT: '只有 Agent 帳號可以設定社群成員授權。',
  NOT_A_COMMUNITY: '找不到這個社群聊天。',
  NOT_A_MEMBER: '這個成員不在此社群聊天的成員清單中。',
  OWN_MEMBER: 'Agent 帳號自己的成員不能授權。',
};

const view = (grant: CommunityMemberGrant) => ({ role: grant.role, level: grant.level, status: grant.status, version: grant.version, updatedAt: grant.updatedAt });

/** Serve one community grant request. Main checks the request with the contract schema again, and the repository checks the chat, the account and the member. */
export async function handleCommunityGrantRequest(request: CommunityGrantRequest, deps: CommunityGrantDispatchDeps): Promise<IpcResult> {
  const { communityGrants, failure } = deps;
  const requestId = request.requestId;
  try {
    if (request.type === 'listCommunityMembers') {
      const parsed = ListCommunityMembersRequestSchema.safeParse({ accountId: request.accountId, chatId: request.chatId });
      if (!parsed.success) return failure(requestId, 'COMMUNITY_GRANT_INVALID', ERROR_MESSAGES.INVALID_INPUT);
      const listed = await communityGrants.listMembers(parsed.data.accountId, parsed.data.chatId);
      if (!listed) return failure(requestId, 'COMMUNITY_GRANT_NOT_A_COMMUNITY', ERROR_MESSAGES.NOT_A_COMMUNITY);
      return { type: request.type, requestId, ok: true, squareMid: listed.squareMid,
        members: listed.members.map((member) => ({ memberMid: member.memberMid, nickname: member.nickname, grant: member.grant ? view(member.grant) : null })) };
    }
    const parsed = SetCommunityMemberGrantRequestSchema.safeParse({ accountId: request.accountId, chatId: request.chatId, memberMid: request.memberMid,
      role: request.role, level: request.level, status: request.status });
    if (!parsed.success) return failure(requestId, 'COMMUNITY_GRANT_INVALID', ERROR_MESSAGES.INVALID_INPUT);
    const grant = await communityGrants.setGrant(parsed.data);
    return { type: request.type, requestId, ok: true, grant: view(grant) };
  } catch (error) {
    if (error instanceof CommunityGrantError) return failure(requestId, `COMMUNITY_GRANT_${error.code}`, ERROR_MESSAGES[error.code]);
    throw error;
  }
}
