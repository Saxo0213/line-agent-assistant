import type { JobRequester, SpeakerCapabilities } from './agent-job-environment.js';

const ROLE_LABELS: Record<JobRequester, string> = { admin: '主要管理者', member: '白名單成員' };
/** The reply for an action that the run cannot do. */
export const SPEAKER_ESCALATION_REPLY = '這需要主要管理者處理';

const clip = (value: string | null, max = 40): string => (value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * The 「本輪發話者」 block of one run of a LINE group or room job. It goes in the user message, never in the system prompt, and the
 * caller builds it again for each run. Content: the display name, the role, and what this run can do. It holds no MID.
 */
export function formatSpeakerBlock(input: { name: string | null; requester: JobRequester; abilities: SpeakerCapabilities; extensionServers: string[] }): string {
  const { abilities } = input;
  const can: string[] = [];
  if (abilities.fileRead) can.push('讀取檔案（Read、Glob、Grep）');
  if (abilities.fileWrite) can.push('寫入與修改檔案（Write、Edit）');
  if (abilities.deleteFiles) can.push('刪除檔案（MCP 工具 delete_files，檔案進資源回收筒）');
  if (abilities.saveAttachment) can.push('把本聊天室附件存進可寫資料夾（MCP 工具 save_message_attachment）');
  if (abilities.localCommands) can.push('本機指令（Bash／PowerShell）');
  if (abilities.chatHistory) can.push('查詢本聊天室訊息紀錄（MCP 工具 query_target_messages_by_time、query_target_messages）');
  if (abilities.send) can.push('傳送訊息與檔案到本聊天室（MCP 工具 send_to_target）');
  else if (abilities.sendFiles) can.push('傳送本聊天室綁定資料夾內的檔案到本聊天室（MCP 工具 send_to_target）');
  if (input.extensionServers.length > 0) can.push(`擴充 MCP 工具（${input.extensionServers.map((name) => `mcp__${name}`).join('、')}…）`);
  return [
    '【本輪發話者】',
    `發話者：${clip(input.name) || '（名稱不明）'}`,
    `身分：${ROLE_LABELS[input.requester]}`,
    `本輪可用：${can.length > 0 ? can.join('；') : '無'}`,
    `沒有列在「本輪可用」的能力，回覆「${SPEAKER_ESCALATION_REPLY}」。`,
  ].join('\n');
}
