import { describe, expect, it } from 'vitest';
import type { DistillItem } from '@line-agent/database';
import {
  buildDistillPrompt, buildDistillTranscript, DISTILL_CARD_LINE, hasSubstantiveItems, MAX_DISTILL_CHARS, MAX_DISTILL_FACTS, MEMORY_GUIDANCE,
  isEmptyDistillOutput, parseMemoryDeltaTagged, stripEchoedPromptLabel,
} from './distill-prompt.js';

const item = (user: string, assistant: string, index = 0): DistillItem => ({ itemId: `item-${index}`, at: new Date(1_700_000_000_000 + index), userTexts: user ? [user] : [], assistantText: assistant });
const facts = (output: string) => parseMemoryDeltaTagged(output).map((entry) => entry.fact);

describe('distill prompt (port of CliTalkAgent build_distill_prompt)', () => {
  it('has the schedule card line first, the transcript, the instructions, the (none) convention and the label line last', () => {
    const prompt = buildDistillPrompt([item('我偏好繁體中文', '好的，我會用繁體中文')]);
    expect(prompt.split('\n')[0]).toBe(DISTILL_CARD_LINE);
    expect(DISTILL_CARD_LINE).toBe('[排程] 對話整理');
    expect(prompt).toContain('USER: 我偏好繁體中文');
    expect(prompt).toContain('ASSISTANT: 好的');
    expect(prompt).toContain('(none)');
    expect(prompt).toContain('#標籤');
    expect(prompt).toContain('=== 最近對話 ===');
    expect(prompt.endsWith('耐久事實（每行一條，照範例輸出格式）：')).toBe(true);
  });

  it('quotes the memory guidance word for word (single source)', () => {
    const prompt = buildDistillPrompt([item('hi', 'hello')]);
    expect(prompt).toContain(MEMORY_GUIDANCE);
    expect(prompt).toContain('7 天');
    expect(prompt).toContain('祈使句');
  });

  it('writes the texts of the person and the Agent only: empty parts and the /agent prefix are left out', () => {
    const transcript = buildDistillTranscript([
      { itemId: 'a', at: new Date(), userTexts: ['/agent codex 我住在高雄', '   ', ''], assistantText: '' },
      { itemId: 'b', at: new Date(), userTexts: [], assistantText: '收到' },
    ]);
    expect(transcript).toBe('USER: 我住在高雄\nASSISTANT: 收到\n');
  });

  it('cuts the transcript from the oldest end above 8000 characters and keeps the newest text', () => {
    const items = [item('OLD' + 'x'.repeat(5000), '', 0), item('NEW' + 'y'.repeat(5000), '', 1)];
    const transcript = buildDistillTranscript(items);
    expect([...transcript].length).toBe(MAX_DISTILL_CHARS);
    expect(transcript.endsWith('y'.repeat(5000) + '\n')).toBe(true);
    expect(transcript).not.toContain('OLD');
  });

  it('reads at most the newest 40 items', () => {
    const items = Array.from({ length: 45 }, (_, index) => item(`msg-${String(index).padStart(2, '0')}`, '', index));
    const transcript = buildDistillTranscript(items);
    expect(transcript).not.toContain('msg-04');
    expect(transcript).toContain('msg-05');
    expect(transcript).toContain('msg-44');
  });

  it('knows when there is no substantive text', () => {
    expect(hasSubstantiveItems([])).toBe(false);
    expect(hasSubstantiveItems([item('', ''), item('  ', ' \n ')])).toBe(false);
    expect(hasSubstantiveItems([item('', 'a reply')])).toBe(true);
    expect(hasSubstantiveItems([item('/agent claude ', '')])).toBe(false);
  });
});

describe('empty distill output', () => {
  it('is only empty text or (none) lines; a bare list prefix is a parse failure', () => {
    for (const empty of ['', '  \n ', '(none)', ' (none) \n(none)']) expect(isEmptyDistillOutput(empty)).toBe(true);
    for (const notEmpty of ['1.\n2.', '- ', '。。。', 'none', '(none)\n1.']) expect(isEmptyDistillOutput(notEmpty)).toBe(false);
    expect(parseMemoryDeltaTagged('1.\n2.')).toEqual([]);
  });
});

describe('distill parser (port of CliTalkAgent parse_memory_delta_tagged)', () => {
  it('accepts bullets, numbers and plain lines, drops empty lines and noise, and removes exact duplicates', () => {
    const output = '- 使用者偏好繁體中文回覆\n* 專案部署在 LAN 內網\n1. 後端用 PostgreSQL 18\n\n.\n使用者偏好繁體中文回覆\n';
    expect(facts(output)).toEqual(['使用者偏好繁體中文回覆', '專案部署在 LAN 內網', '後端用 PostgreSQL 18']);
  });

  it('gives no fact for an empty answer', () => {
    expect(facts('(none)')).toEqual([]);
    expect(facts('none\n無\n沒有')).toEqual([]);
    expect(facts('')).toEqual([]);
    expect(facts('N/A\n（無）\n无')).toEqual([]);
  });

  it('takes at most 12 facts from a runaway output', () => {
    const output = Array.from({ length: 100 }, (_, index) => `- 事實編號${index}`).join('\n');
    expect(parseMemoryDeltaTagged(output)).toHaveLength(MAX_DISTILL_FACTS);
    expect(MAX_DISTILL_FACTS).toBe(12);
  });

  it('drops an echoed prompt label and keeps a fact that follows the label', () => {
    const output = '耐久事實：\n耐久事實（每行一條）：\n耐久事實（每行一條，照範例輸出格式）：\n耐久事實:\n- 使用者偏好繁體中文回覆\n耐久事實：使用者正在規劃日本關西旅行';
    expect(facts(output)).toEqual(['使用者偏好繁體中文回覆', '使用者正在規劃日本關西旅行']);
  });

  it('keeps a real fact that only starts with the label word', () => {
    expect(facts('耐久事實很重要，使用者要求每次都要記')).toEqual(['耐久事實很重要，使用者要求每次都要記']);
    expect(stripEchoedPromptLabel('耐久事實')).toBe('耐久事實');
  });

  it('rejects the last line of the prompt itself (the label drift guard)', () => {
    const prompt = buildDistillPrompt([item('hi', 'hello')]);
    const lastLine = prompt.split('\n').at(-1)!;
    expect(facts(lastLine)).toEqual([]);
  });

  it('splits the trailing bilingual tags from the fact and removes duplicates by the fact without tags', () => {
    const parsed = parseMemoryDeltaTagged('使用者偏好繁體中文回覆 #偏好 #preference #繁體中文\n使用者偏好繁體中文回覆 #other\n專案代號為 KCG #專案 #project');
    expect(parsed).toEqual([
      { fact: '使用者偏好繁體中文回覆', tags: ['偏好', 'preference', '繁體中文'] },
      { fact: '專案代號為 KCG', tags: ['專案', 'project'] },
    ]);
  });

  it('keeps a short fact such as a name, and drops a line of punctuation only', () => {
    expect(facts('KCG\n---\n...')).toEqual(['KCG']);
  });

  it('accepts a number with a bracket and a line that has no list prefix', () => {
    expect(facts('12) 使用者住在旗津\n使用者養了一隻狗')).toEqual(['使用者住在旗津', '使用者養了一隻狗']);
  });
});
