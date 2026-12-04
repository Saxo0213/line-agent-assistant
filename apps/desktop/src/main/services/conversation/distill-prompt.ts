import { AGENT_SCHEDULE_PROMPT_PREFIX } from '@line-agent/contracts';
import type { DistillItem } from '@line-agent/database';
import { parseAgentPromptPrefix } from '../trigger-router.js';

/**
 * Port of CliTalkAgent memory_distill.rs (build_distill_prompt, parse_memory_delta_tagged) and memory_guidance.rs (MEMORY_GUIDANCE).
 * Both are pure. The prompt text is Traditional Chinese, as in the original.
 */

/** The most Turns that the prompt reads (the newest). The database claim already gives at most this many. */
export const MAX_DISTILL_TURNS = 40;
/** The most characters of the transcript. A longer transcript is cut from the oldest end. */
export const MAX_DISTILL_CHARS = 8000;
/** The most facts that one run saves. */
export const MAX_DISTILL_FACTS = 12;

/** The one text of the rules for what is worth saving as a memory (CliTalkAgent MEMORY_GUIDANCE, word for word). */
export const MEMORY_GUIDANCE = [
  '- 用陳述句記錄事實、不用祈使句：寫「使用者偏好簡短回覆」，不寫「回覆要簡短」——祈使句在日後的對話會被誤讀成當下指令。',
  '- 7 天測試：7 天後就會過期的事不要存（任務進度、commit hash、PR 編號、暫時狀態一律禁止）。',
  '- 優先存「能減少未來被糾正」的事：使用者糾正過你的內容、使用者的長期偏好、環境的長期事實。',
].join('\n');

/**
 * The first line of the prompt has the form of a schedule card (`[排程] <title>`). The Jobs page shows a schedule-queue job with its badge and the
 * title from this line, so the run is labelled 「對話整理」 there without a change of the page.
 */
export const DISTILL_CARD_LINE = `${AGENT_SCHEDULE_PROMPT_PREFIX}對話整理`;

/** The text of a person's message as the Agent saw it: the `/agent <provider>` prefix is not a part of what the person said. */
const personText = (text: string): string => (parseAgentPromptPrefix(text)?.prompt ?? text).trim();

/** True when at least one item has a non-empty text of the person or of the Agent (CliTalkAgent has_substantive_turns). */
export function hasSubstantiveItems(items: readonly DistillItem[]): boolean {
  return items.some((item) => item.userTexts.some((text) => personText(text).length > 0) || item.assistantText.trim().length > 0);
}

/** The transcript of the newest items: `USER: ` and `ASSISTANT: ` lines, cut from the oldest end above MAX_DISTILL_CHARS characters. */
export function buildDistillTranscript(items: readonly DistillItem[]): string {
  const recent = items.slice(Math.max(0, items.length - MAX_DISTILL_TURNS));
  let transcript = '';
  for (const item of recent) {
    const user = item.userTexts.map(personText).filter((text) => text.length > 0).join('\n');
    const assistant = item.assistantText.trim();
    if (user) transcript += `USER: ${user}\n`;
    if (assistant) transcript += `ASSISTANT: ${assistant}\n`;
  }
  const characters = [...transcript];
  return characters.length > MAX_DISTILL_CHARS ? characters.slice(characters.length - MAX_DISTILL_CHARS).join('') : transcript;
}

/** The prompt of the distill run (CliTalkAgent build_distill_prompt, with the schedule card line first). */
export function buildDistillPrompt(items: readonly DistillItem[]): string {
  const transcript = buildDistillTranscript(items);
  return `${DISTILL_CARD_LINE}\n`
    + '你是記憶濃縮器。讀下面這段最近的對話，抽出**少數幾條值得長期記住的耐久事實**——'
    + '使用者的偏好、做過的決定、承諾、穩定的專案狀態或設定。\n'
    + `記憶書寫守則（Phase 4-2，每條事實都要通過）：\n${MEMORY_GUIDANCE}\n`
    + '格式規則：\n'
    + '- 只記「跨對話仍成立」的事實；忽略一次性的閒聊、過程細節、已完成的瑣事。\n'
    + '- 每行**一條**、精簡、可獨立理解（不要代名詞如「它/這個」指涉對話）。\n'
    + '- 不要編號、不要前綴符號、不要解釋、不要開場白或結語。\n'
    + '- 每條事實**尾端**附 2-4 個雙語關鍵字標籤（繁中＋English），格式為 `#標籤`，'
    + '讓記憶跨語言可召回。例：`… #偏好 #preference`。\n'
    + '- 沒有任何值得長期記住的就只回一行：(none)\n\n'
    + '範例輸入：\n'
    + 'USER: 我之後都用繁體中文，然後我們專案叫 KCG\n'
    + 'ASSISTANT: 好的，已記下。\n'
    + '範例輸出：\n'
    + '使用者偏好繁體中文回覆 #偏好 #preference #繁體中文\n'
    + '專案代號為 KCG #專案 #project #KCG\n\n'
    + `=== 最近對話 ===\n${transcript}=== 結束 ===\n\n耐久事實（每行一條，照範例輸出格式）：`;
}

/** The label word at the end of the prompt. A model often writes this line back as its first output line. */
const DISTILL_LABEL = '耐久事實';

/**
 * Removes a prompt label that the model wrote back at the start of a line. Returns null when the line is only the label (drop it), the text after
 * the label when a fact follows it, and the line as it is when it is not a label (no colon after the word).
 */
export function stripEchoedPromptLabel(fact: string): string | null {
  if (!fact.startsWith(DISTILL_LABEL)) return fact;
  let rest = fact.slice(DISTILL_LABEL.length).trimStart();
  // A note in brackets can stand between the label and the colon (full width and half width).
  if (rest.startsWith('（')) { const end = rest.indexOf('）'); rest = end >= 0 ? rest.slice(end + 1) : rest.slice(1); }
  else if (rest.startsWith('(')) { const end = rest.indexOf(')'); rest = end >= 0 ? rest.slice(end + 1) : rest.slice(1); }
  rest = rest.trimStart();
  const colon = rest.startsWith('：') || rest.startsWith(':');
  if (!colon) return fact;
  const content = rest.slice(1).trim();
  return content.length === 0 ? null : content;
}

/** Removes a list prefix: a bullet (`- * • ・ ‧ – —`) or a number (`1.` `12)`). */
function stripListPrefix(line: string): string {
  const trimmed = line.trimStart();
  for (const bullet of ['- ', '* ', '• ', '・', '‧ ', '– ', '— ']) {
    if (trimmed.startsWith(bullet)) return trimmed.slice(bullet.length).trim();
  }
  const number = /^(\d+)[.)]/.exec(trimmed);
  return number ? trimmed.slice(number[0].length).trim() : trimmed;
}

/** Splits the trailing `#tag` words from a line. Returns the fact without them and the tags (without the `#`), in order. */
function splitTrailingTags(line: string): { fact: string; tags: string[] } {
  const tokens = line.split(/\s+/).filter((token) => token.length > 0);
  let tagStart = tokens.length;
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index]!;
    if (token.startsWith('#') && [...token].length > 1) tagStart = index; else break;
  }
  return {
    fact: tokens.slice(0, tagStart).join(' ').trim(),
    tags: tokens.slice(tagStart).map((token) => token.replace(/^#+/, '')).filter((token) => token.length > 0),
  };
}

const EMPTY_ANSWERS = new Set(['(none)', 'none', 'n/a', '無', '沒有', '（無）', '无']);

/**
 * True when the trimmed original output is empty, or each non-empty line of it is `(none)`. Such an output is a valid "nothing to save".
 * The check uses the original text: a list prefix is not removed first, so an output like `1.` is not empty.
 */
export function isEmptyDistillOutput(output: string): boolean {
  return output.split(/\r?\n/).every((raw) => {
    const line = raw.trim();
    return line.length === 0 || line.toLowerCase() === '(none)';
  });
}

/**
 * Parses the output of the distill run into facts with their tags (CliTalkAgent parse_memory_delta_tagged). It accepts bullets, numbers and plain
 * lines; it drops empty lines, an echoed prompt label, an empty answer ((none), none, 無, 沒有), a line without a letter or digit, and a fact that
 * was seen already (the key is the fact without its tags). At most MAX_DISTILL_FACTS facts.
 */
export function parseMemoryDeltaTagged(output: string): Array<{ fact: string; tags: string[] }> {
  const seen = new Set<string>();
  const facts: Array<{ fact: string; tags: string[] }> = [];
  for (const raw of output.split(/\r?\n/)) {
    const line = stripListPrefix(raw.trim());
    if (line.length === 0) continue;
    const split = splitTrailingTags(line);
    if (split.fact.length === 0) continue;
    const fact = stripEchoedPromptLabel(split.fact);
    if (fact === null) continue;
    if (EMPTY_ANSWERS.has(fact.toLowerCase())) continue;
    if (!/[\p{L}\p{N}]/u.test(fact)) continue;
    if (seen.has(fact)) continue;
    seen.add(fact);
    facts.push({ fact, tags: split.tags });
    if (facts.length >= MAX_DISTILL_FACTS) break;
  }
  return facts;
}
