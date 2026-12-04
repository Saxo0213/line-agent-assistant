import { describe, expect, it } from 'vitest';
import { ANSWERED_POINTS_TITLE, REPLAN_BLOCK_LIMITS, REPLAN_LINE, renderReplanPrompt, SENT_PARTS_TITLE, TOOL_ACTIONS_TITLE } from './turn-prompt.js';

describe('REPLAN prompt', () => {
  it('starts with the marker line, then the Turn text, then the blocks that have entries', () => {
    const text = renderReplanPrompt({ turnText: 'one\ntwo', sentParts: ['sent A', 'sent B'], answeredPoints: ['point A'], toolActions: ['list_targets (3 results)'] });
    expect(text.split('\n')[0]).toBe(REPLAN_LINE);
    expect(text).toBe([REPLAN_LINE, 'one', 'two', '', SENT_PARTS_TITLE, '1. sent A', '2. sent B', '', ANSWERED_POINTS_TITLE, '1. point A', '',
      TOOL_ACTIONS_TITLE, '1. list_targets (3 results)'].join('\n'));
  });

  it('leaves out an empty block and keeps only the newest entries and the first characters of a long one', () => {
    expect(renderReplanPrompt({ turnText: 'x', sentParts: [], answeredPoints: [], toolActions: [] })).toBe(`${REPLAN_LINE}\nx`);
    const many = Array.from({ length: REPLAN_BLOCK_LIMITS.entries + 5 }, (_, index) => `part ${index}`);
    const text = renderReplanPrompt({ turnText: 'x', sentParts: many, answeredPoints: [], toolActions: [] });
    expect(text).not.toContain('part 0\n');
    expect(text).toContain(`part ${many.length - 1}`);
    const long = renderReplanPrompt({ turnText: 'x', sentParts: ['y'.repeat(REPLAN_BLOCK_LIMITS.chars + 50)], answeredPoints: [], toolActions: [] });
    expect(long).toContain(`${'y'.repeat(REPLAN_BLOCK_LIMITS.chars)}...`);
  });
});
