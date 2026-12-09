import { AcpBotSaveRequestSchema, AcpBotTestRequestSchema, type AcpBotRegistryErrorCode, type IpcRequest, type IpcResult } from '@line-agent/contracts';
import { AcpBotRegistryError } from '@line-agent/database';
import type { AcpBotService } from '../../services/acp-bot-service.js';
import { ACP_BOT_PATH_PROBLEM_TEXT, checkAcpBotPaths } from '../../services/acp-bot/paths.js';

const ACP_BOT_REQUEST_TYPE_LIST = [
  'acpBotList', 'acpBotSave', 'acpBotDelete', 'acpBotTest', 'acpBotStop', 'acpBotApprove', 'acpBotReject',
] as const;

/** The request types that the ACP bot handler serves. */
export const ACP_BOT_REQUEST_TYPES: ReadonlySet<string> = new Set<string>(ACP_BOT_REQUEST_TYPE_LIST);

export type AcpBotRequest = Extract<IpcRequest, { type: typeof ACP_BOT_REQUEST_TYPE_LIST[number] }>;

export function isAcpBotRequest(request: IpcRequest): request is AcpBotRequest {
  return ACP_BOT_REQUEST_TYPES.has(request.type);
}

/** The values that the ACP bot handler reads. */
export interface AcpBotDispatchDeps {
  acpBots: Pick<AcpBotService, 'list' | 'save' | 'remove' | 'test' | 'stop' | 'approve' | 'reject'>;
  failure: (requestId: string, code: string, message: string) => IpcResult;
}

const REGISTRY_MESSAGES: Readonly<Record<AcpBotRegistryErrorCode, string>> = {
  NAME_TAKEN: '這個名稱已被使用。',
  NOT_FOUND: '找不到這個 ACP Bot。',
  NOT_PENDING: '沒有待確認的登錄。',
  NOT_APPROVED: '尚未核准的 ACP Bot 不能啟用。',
};

/** Serve one ACP bot request. Main checks the request with the contract schema again and reads the disk for the command and the folder. */
export async function handleAcpBotRequest(request: AcpBotRequest, deps: AcpBotDispatchDeps): Promise<IpcResult> {
  const { acpBots, failure } = deps;
  const requestId = request.requestId;
  try {
    if (request.type === 'acpBotList') return { type: request.type, requestId, ok: true, bots: await acpBots.list() };
    if (request.type === 'acpBotSave') {
      const parsed = AcpBotSaveRequestSchema.safeParse({ bot: request.bot });
      if (!parsed.success) return failure(requestId, 'ACP_BOT_INVALID', parsed.error.issues[0]?.message ?? '欄位內容不正確。');
      const problem = await checkAcpBotPaths(parsed.data.bot);
      if (problem) return failure(requestId, `ACP_BOT_${problem}`, ACP_BOT_PATH_PROBLEM_TEXT[problem]);
      return { type: request.type, requestId, ok: true, bot: await acpBots.save(parsed.data.bot) };
    }
    if (request.type === 'acpBotDelete') return { type: request.type, requestId, ok: true, deleted: await acpBots.remove(request.botId) };
    if (request.type === 'acpBotTest') {
      const parsed = AcpBotTestRequestSchema.safeParse({ command: request.command, args: request.args, cwd: request.cwd });
      if (!parsed.success) return failure(requestId, 'ACP_BOT_INVALID', parsed.error.issues[0]?.message ?? '欄位內容不正確。');
      return { type: request.type, requestId, ok: true, ...await acpBots.test(parsed.data) };
    }
    if (request.type === 'acpBotStop') return { type: request.type, requestId, ok: true, stopped: await acpBots.stop(request.botId) };
    if (request.type === 'acpBotApprove') return { type: request.type, requestId, ok: true, bot: await acpBots.approve(request.botId) };
    if (request.type === 'acpBotReject') return { type: request.type, requestId, ok: true, bot: await acpBots.reject(request.botId) };
  } catch (error) {
    if (error instanceof AcpBotRegistryError) return failure(requestId, `ACP_BOT_${error.code}`, REGISTRY_MESSAGES[error.code]);
    throw error;
  }
  // The guard makes this line unreachable.
  throw new Error('Unreachable: unknown ACP bot request type');
}
