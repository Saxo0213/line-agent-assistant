import type { SettledAttachmentWait } from '@line-agent/database';
import { humanSize } from './agent-attachments.js';

/** The first line of the prompt of a download-complete continuation job. */
export const FILE_DOWNLOADED_LINE = '[LINEJS: file downloaded]';

const KIND_LABELS: Record<string, string> = { image: '圖片', video: '影片', audio: '語音', file: '檔案', sticker: '貼圖' };

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim().slice(0, 200);

/** "[圖片] name（size）" with the parts that are known. */
function fileLabel(wait: SettledAttachmentWait): string {
  const name = wait.name ? ` ${oneLine(wait.name)}` : '';
  const size = wait.sizeBytes !== null && Number.isFinite(wait.sizeBytes) ? `（${humanSize(wait.sizeBytes)}）` : '';
  return `[${KIND_LABELS[wait.kind] ?? wait.kind}]${name}${size}`;
}

/**
 * The stored prompt of the continuation job: the marker line, then one line for each attachment. A ready file gets its attachment block when the
 * job runs (the reply context adds the copy of the file), so no path is stored here. A failed or expired attachment states `下載失敗：原因`.
 */
export function fileDownloadedPrompt(waits: readonly SettledAttachmentWait[]): string {
  const lines = waits.map((wait) => {
    if (wait.status === 'ready') return `下載完成：${fileLabel(wait)}（attachmentId: ${wait.attachmentId}）`;
    const reason = wait.status === 'expired' ? '檔案已過期' : wait.error ? oneLine(wait.error) : '未知原因';
    return `下載失敗：${fileLabel(wait)}（原因：${reason}）（attachmentId: ${wait.attachmentId}）`;
  });
  return `${FILE_DOWNLOADED_LINE}\n${lines.join('\n')}`;
}
