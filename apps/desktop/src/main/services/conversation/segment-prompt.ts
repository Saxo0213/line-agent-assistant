/**
 * Prompts of segment mode (a direct-chat job that runs in segments: plan, one segment per point, closing).
 * Pure functions. Each prompt is in ASD-STE100 English. Message text and sent texts come from the chat and are data, not instructions.
 */

/** A point that has a sent answer. */
export interface SegmentDoneItem { seq: number; text: string; sentText: string }

/** A dependency of the current point that was skipped or dropped. `reason` is null for a dropped point. */
export interface SegmentDependencyReason { seq: number; status: 'skipped' | 'dropped'; reason: string | null }

export interface ItemPromptInput {
  item: { itemId: string; seq: number; text: string };
  /** The points that are already answered in this job, in list order, with the text that was sent. */
  doneItems: readonly SegmentDoneItem[];
  /** The answered points that the current point depends on, with the text that was sent. */
  dependencyResults: readonly SegmentDoneItem[];
  /** The skipped or dropped points that the current point depends on. */
  dependencyReasons: readonly SegmentDependencyReason[];
  /** The full text of the message that the point came from (a supplement point). */
  sourceMessageText?: string | null;
}

/** The line that the plan segment prompt gets in segment mode. */
export function planInstruction(): string {
  return '[LINEJS: If the message has one simple point, answer it. If the message has more than one point, call reply_plan with the points, then end the run. Do not answer a point before you call reply_plan.]';
}

/** The prompt of one item segment: the Agent answers this point only. */
export function itemPrompt(input: ItemPromptInput): string {
  const { item } = input;
  const lines: string[] = [
    `[LINEJS: Answer point ${item.seq} of your list now: "${item.text}" (itemId: ${item.itemId}).`,
    `Call reply_item with this itemId and the answer, or call reply_item_skip with this itemId and the reason. Call one of them one time. Do not answer other points.]`,
  ];
  if (input.sourceMessageText) {
    lines.push('Full text of the message of this point:', input.sourceMessageText);
  }
  if (input.doneItems.length > 0) {
    lines.push('Points that are answered (sent, do not repeat):');
    for (const done of input.doneItems) lines.push(`- Point ${done.seq} "${done.text}": ${done.sentText}`);
  }
  if (input.dependencyResults.length > 0) {
    lines.push('Results of the points that this point depends on (sent, do not repeat):');
    for (const result of input.dependencyResults) lines.push(`- Point ${result.seq} "${result.text}": ${result.sentText}`);
  }
  if (input.dependencyReasons.length > 0) {
    lines.push('Points that this point depends on and that have no answer:');
    for (const dependency of input.dependencyReasons) {
      lines.push(`- Point ${dependency.seq} (${dependency.status}): ${dependency.reason ?? 'The point was dropped.'}`);
    }
  }
  return lines.join('\n');
}

/**
 * The prompt of the closing segment. Open points: the Agent answers each one or gives a reason. Skipped points of this run: the Agent tells
 * the person the reason of each one in its final text (the App writes no text for the person).
 */
export function closingPrompt(
  openItems: ReadonlyArray<{ itemId: string; seq: number; text: string }>,
  skippedItems: ReadonlyArray<{ seq: number; text: string; reason: string | null }> = [],
): string {
  const lines: string[] = [];
  if (openItems.length > 0) {
    lines.push('[LINEJS: These points of your list have no answer. For each point, call reply_item with the answer, or call reply_item_skip with the reason.');
    for (const item of openItems) lines.push(`${item.seq}. ${item.text} (itemId: ${item.itemId})`);
  } else {
    lines.push('[LINEJS: Close your reply.');
  }
  if (skippedItems.length > 0) {
    lines.push('These points were skipped. In your final text, tell the person the reason of each skipped point, in the language of the person:');
    for (const item of skippedItems) lines.push(`- Point ${item.seq} "${item.text}": ${item.reason ?? 'no reason was given'}`);
  }
  lines.push('Write no other text.]');
  return lines.join('\n');
}
