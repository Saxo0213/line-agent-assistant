import { ACP_PERMISSION_KINDS, type AcpAdminPermissionDecision, type AcpPermissionKind, type AcpPermissionOption } from '@line-agent/contracts';

/** The LINE texts of the ACP bots (docs/architecture/acp-bots.md, section "LINE 路由"). */

/** The answer words of the Primary Admin to a tool question, and the decision of each. */
export const ACP_ANSWER_WORDS: Readonly<Record<string, AcpAdminPermissionDecision>> = {
  允許: 'allow_once',
  一律允許: 'allow_always',
  拒絕: 'reject_once',
  一律拒絕: 'reject_always',
};

const OPTION_WORDS: Readonly<Record<AcpPermissionOption['kind'], string>> = {
  allow_once: '允許', allow_always: '一律允許', reject_once: '拒絕', reject_always: '一律拒絕',
};

/** An ACP tool kind that the registry does not know (for example `switch_mode`) is `other`. */
export function mapAcpToolKind(kind: string): AcpPermissionKind {
  return (ACP_PERMISSION_KINDS as readonly string[]).includes(kind) ? kind as AcpPermissionKind : 'other';
}

/** The question to the Primary Admin. An empty title of the agent becomes the tool kind. */
export function permissionQuestionText(botName: string, title: string, kind: string, options: readonly AcpPermissionOption[]): string {
  const words = [...new Set(options.map((option) => OPTION_WORDS[option.kind]))];
  return `【${botName}】要求使用工具：${title === '' ? kind : title}（${kind}）。引用本訊息回覆：${words.join('／')}。`;
}

/** The reply of a finished turn. `end_turn` gives the text; another stop reason adds 「（stop_reason）」. */
export function turnReplyText(botName: string, stopReason: string, text: string): string {
  const body = text.trim();
  if (stopReason === 'end_turn') return body === '' ? `【${botName}】已完成，沒有文字回覆。` : `【${botName}】${body}`;
  return `【${botName}】${body}（${stopReason}）`;
}

export const turnFailureText = (botName: string, errorCode: string): string => `【${botName}】失敗（${errorCode}）。`;
export const queuedNoticeText = (botName: string, ahead: number): string => `已排入【${botName}】，前面還有 ${ahead} 則。`;
export const answeredNoticeText = (botName: string): string => `已回覆【${botName}】。`;
export const AT_NAME_EMPTY_TEXT = '請在 @名稱 後輸入內容。';
export const QUESTION_CLOSED_TEXT = '此詢問已處理。';
export const OPTION_MISSING_TEXT = '此工具不提供這個選項。';
export const BOT_USAGE_TEXT = '用法：/bot、/bot stop <名稱>、/bot clear <名稱>';
export const NO_BOTS_TEXT = '尚未登錄 ACP Bot。';
export const botNotFoundText = (name: string): string => `找不到 ACP Bot：${name}。`;
export const stoppedNoticeText = (botName: string, wasRunning: boolean): string => wasRunning ? `已停止【${botName}】目前一輪。` : `【${botName}】目前沒有執行中的一輪。`;
export const clearedNoticeText = (botName: string, count: number): string => `已清除【${botName}】排隊中的 ${count} 則。`;

const APPROVAL_WORDS = { approved: '已核准', pending: '待確認', rejected: '已拒絕' } as const;
const RUNTIME_WORDS = { stopped: '未啟動', idle: '閒置', running: '執行中', error: '錯誤' } as const;

export interface AcpBotListLine {
  name: string;
  approval: keyof typeof APPROVAL_WORDS;
  enabled: boolean;
  state: keyof typeof RUNTIME_WORDS;
  errorCode: string | null;
  queuedTurns: number;
  openPermissionRequests: number;
}

/** The `/bot` list: one line for each bot. A pending registration says where to confirm it. */
export function botListText(items: readonly AcpBotListLine[]): string {
  if (items.length === 0) return NO_BOTS_TEXT;
  return items.map((item) => {
    const approval = item.approval === 'pending' ? `${APPROVAL_WORDS.pending}（請在設定頁確認）` : APPROVAL_WORDS[item.approval];
    const state = item.state === 'error' && item.errorCode ? `${RUNTIME_WORDS.error}（${item.errorCode}）` : RUNTIME_WORDS[item.state];
    return `【${item.name}】${approval}｜${item.enabled ? '啟用' : '停用'}｜${state}｜排隊 ${item.queuedTurns}｜待回覆詢問 ${item.openPermissionRequests}`;
  }).join('\n');
}
