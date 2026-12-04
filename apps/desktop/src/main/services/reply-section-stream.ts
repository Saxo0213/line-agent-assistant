/** A section shorter than this joins the next section (text without 【 headings). */
export const REPLY_SECTION_MIN_CHARS = 40;

const TIMESTAMP_PREFIX = /^\s*\[(?:(?:0?[1-9]|1[0-2])\/(?:0?[1-9]|[12]\d|3[01]) )?(?:[01]?\d|2[0-3]):[0-5]\d\][ \t　]*/;
const HEADING_START = /(^|\n)[ \t]*【/g;
const BLANK_LINE = /\n[ \t\r]*\n\s*/g;

/**
 * Cuts the streamed text of one step of a Claude run into sections.
 * - A section is the text before the first 【 heading, or one 【 heading with its content up to the next 【 heading.
 * - Text without a 【 heading is cut at blank lines. A section of fewer than REPLY_SECTION_MIN_CHARS characters joins the next one.
 * - A section is complete when the next section starts, or when the step ends (`end`). `push` returns only complete sections, in order.
 * - The text of a section is trimmed and a leading `[HH:MM]` stamp is removed, the same as the text of the step in the bridge.
 */
export class ReplySectionStream {
  private text = '';
  private offset = 0;
  private stamped = false;
  private firstCut = false;

  /** Adds streamed text. Returns the sections that are complete now. */
  push(delta: string): string[] {
    this.text += delta;
    return this.take(false);
  }

  /** The step ends: returns the remaining text as the last section and clears the state. */
  end(): string[] {
    const sections = this.take(true);
    this.reset();
    return sections;
  }

  /** Forgets the text of the step (a new step or a new attempt). */
  reset(): void {
    this.text = '';
    this.offset = 0;
    this.stamped = false;
    this.firstCut = false;
  }

  private take(final: boolean): string[] {
    if (!this.stamped) {
      const head = this.text.trimStart();
      if (head === '') return [];
      // A time stamp may arrive in parts: wait for its closing bracket.
      if (head.startsWith('[') && !head.includes(']') && !final) return [];
      this.text = this.text.replace(TIMESTAMP_PREFIX, '');
      this.stamped = true;
    }
    const sections: string[] = [];
    for (;;) {
      const rest = this.text.slice(this.offset);
      if (rest.trim() === '') break;
      const cut = nextCut(rest, final, !this.firstCut);
      if (cut < 0) break;
      this.firstCut = true;
      const section = rest.slice(0, cut).trim();
      this.offset += cut;
      if (section) sections.push(section);
    }
    return sections;
  }
}

/** The length of the first complete section of `rest` (with the blank text that follows it), or -1 when it is not complete yet. */
function nextCut(rest: string, final: boolean, first: boolean): number {
  const cut = regularCut(rest, final);
  if (!first || rest.trimStart().startsWith('【')) return cut;
  // The first section of the step is complete at the first blank line that has text after it (no minimum length).
  for (const match of rest.matchAll(BLANK_LINE)) {
    const end = match.index + match[0].length;
    if (end >= rest.length) break;
    if (rest.slice(0, match.index).trim() === '') continue;
    return cut >= 0 && cut < end ? cut : end;
  }
  return cut;
}

function regularCut(rest: string, final: boolean): number {
  const heads: number[] = [];
  for (const match of rest.matchAll(HEADING_START)) heads.push(match.index + match[0].length - 1);
  if (heads.length > 0) {
    const first = heads[0]!;
    if (first > 0) return first;
    return heads.length >= 2 ? heads[1]! : final ? rest.length : -1;
  }
  for (const match of rest.matchAll(BLANK_LINE)) {
    const end = match.index + match[0].length;
    if (end >= rest.length) break;
    if (rest.slice(0, match.index).trim().length >= REPLY_SECTION_MIN_CHARS) return end;
  }
  return final ? rest.length : -1;
}
