/** Text parsers of the ACP bot routing (docs/architecture/acp-bots.md, section "LINE 路由"). */

/**
 * `@名稱` or `＠名稱` at the start of the text, followed by white space or the end. A bot name has no white space and no @, so the first
 * word is the whole name. `prompt` is the text after the name.
 */
export function parseAtName(text: string): { name: string; prompt: string } | null {
  const match = /^[@＠]([^\s@＠]+)(?=\s|$)([\s\S]*)$/u.exec(text.trimStart());
  return match ? { name: match[1]!, prompt: match[2]!.trim() } : null;
}

export type AcpBotCommand =
  | { type: 'list' }
  | { type: 'stop'; name: string }
  | { type: 'clear'; name: string }
  | { type: 'usage' };

/** `/bot`, `/bot stop <名稱>` and `/bot clear <名稱>`. Any other text that starts with `/bot` is `usage`. Other text is not a command (null). */
export function parseBotCommand(text: string): AcpBotCommand | null {
  const match = /^\/bot(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  const rest = (match[1] ?? '').trim();
  if (rest === '') return { type: 'list' };
  const sub = /^(stop|clear)\s+(\S+)$/i.exec(rest);
  if (!sub) return { type: 'usage' };
  return { type: sub[1]!.toLowerCase() === 'stop' ? 'stop' : 'clear', name: sub[2]!.replace(/^[@＠]/u, '') };
}
