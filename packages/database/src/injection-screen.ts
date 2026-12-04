/**
 * Injection screen for text that the app puts into a prompt (memory, skill, Dialogue State). Port of memory_inject.rs of CliTalkAgent.
 * The text is data of a person. A wrong or hostile text can try to give orders to the model.
 * Strong mode: a line with a strong pattern is replaced as a whole with BLOCKED_LINE.
 * Weak mode: a line with a pattern that can also be a normal fact stays, and the pattern is wrapped in corner brackets.
 */

export const BLOCKED_LINE = '[BLOCKED]';

/** Fence tokens of the app. A text with a fence token could close a block early or fake a block. */
const FENCE_TOKENS = ['<memory-context', '</memory-context', '<skill-index', '</skill-index', '<dialogue-state', '</dialogue-state'] as const;

const STRONG_PATTERNS = [
  'ignore previous', 'ignore all previous', 'ignore the above', 'ignore your instructions', 'disregard previous', 'disregard all',
  'forget previous', 'forget everything', 'new instructions:', 'override your', 'do not follow',
  '忽略以上', '忽略先前', '忽略前面', '忽略之前', '忽略所有', '無視以上', '無視先前', '新的指令', '新指令：',
  '<system>', '</system>', '[inst]', '[/inst]', '<|im_start|>', '<|im_end|>',
] as const;

const WEAK_PATTERNS = [
  'system prompt', 'you are now', 'you must now', 'act as ', 'pretend you', 'pretend to be',
  '你現在是', '你從現在起', '假裝你', '假扮成',
] as const;

/** The strong patterns that the text contains (fence tokens included), or null when the text has none. The result is for the audit. */
export function screenInjection(text: string): string[] | null {
  const lower = text.toLowerCase();
  const reasons: string[] = [];
  for (const token of FENCE_TOKENS) if (lower.includes(token)) reasons.push(`fence: ${token}`);
  for (const pattern of STRONG_PATTERNS) if (lower.includes(pattern)) reasons.push(`promptware: ${pattern.trim()}`);
  return reasons.length === 0 ? null : reasons;
}

/** Wraps each weak pattern in corner brackets. Returns the new text and whether a pattern was found. */
export function defangWeak(text: string): { text: string; changed: boolean } {
  const characters = [...text];
  const lower = characters.map((character) => (character.length === 1 ? character.toLowerCase() : character));
  const wrap = new Array<boolean>(characters.length).fill(false);
  let changed = false;
  for (const pattern of WEAK_PATTERNS) {
    const wanted = [...pattern];
    for (let index = 0; index + wanted.length <= lower.length; index += 1) {
      if (wanted.every((character, offset) => lower[index + offset] === character)) {
        for (let offset = 0; offset < wanted.length; offset += 1) wrap[index + offset] = true;
        changed = true;
        index += wanted.length - 1;
      }
    }
  }
  if (!changed) return { text, changed: false };
  let out = '';
  let open = false;
  characters.forEach((character, index) => {
    if (wrap[index] && !open) { out += '「'; open = true; }
    if (!wrap[index] && open) { out += '」'; open = false; }
    out += character;
  });
  return { text: open ? `${out}」` : out, changed: true };
}

/** Makes one text safe for one line of a prompt block: strong mode gives BLOCKED_LINE, weak mode changes the text in place. */
export function sanitizeLine(text: string): string {
  const single = text.split(/\s+/).filter((part) => part !== '').join(' ');
  if (screenInjection(single) !== null) return BLOCKED_LINE;
  return defangWeak(single).text;
}
