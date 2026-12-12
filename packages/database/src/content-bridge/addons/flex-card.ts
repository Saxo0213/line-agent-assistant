import { FlexCardSchema, STICON_REPLACE_MAX_BYTES, supportsFlexHeading } from '@line-agent/contracts';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Read only the text boxes in a bounded, standard Flex bubble or carousel.
// Unsupported content retains the original ALT_TEXT-only projection.
export function projectFlexCards(heading: string | null, value: unknown) {
  if (!supportsFlexHeading(heading)) return {};
  let root = value;
  if (typeof value === 'string') {
    if (value.length > STICON_REPLACE_MAX_BYTES || Buffer.byteLength(value, 'utf8') > STICON_REPLACE_MAX_BYTES) return {};
    try { root = JSON.parse(value); } catch { return {}; }
  }
  if (!record(root)) return {};
  const bubbles = root.type === 'carousel' ? root.contents : [root];
  if (!Array.isArray(bubbles) || !bubbles.length || bubbles.length > 6) return {};
  const cards = [];
  let budget = 128;
  for (const bubble of bubbles) {
    if (!record(bubble) || bubble.type !== 'bubble' || !record(bubble.body)) return {};
    const lines: { text: string; bold: boolean }[] = [];
    function box(node: unknown, depth: number): boolean {
      if (!record(node) || node.type !== 'box' || depth > 5 || !Array.isArray(node.contents)) return false;
      for (const child of node.contents) {
        if (--budget < 0 || !record(child)) return false;
        if (child.type === 'box') {
          if (!box(child, depth + 1)) return false;
        } else if (child.type === 'text') {
          if (typeof child.text !== 'string' || lines.length >= 12) return false;
          lines.push({ text: child.text.trim(), bold: child.weight === 'bold' });
        } else if (typeof child.type !== 'string' || !['separator', 'spacer', 'image', 'icon', 'button'].includes(child.type)) return false;
      }
      return true;
    }
    if (bubble.header !== undefined && !box(bubble.header, 0)) return {};
    if (!box(bubble.body, 0) || !lines.length) return {};
    cards.push(lines);
  }
  const parsed = FlexCardSchema.safeParse(cards);
  return parsed.success ? { cards: parsed.data } : {};
}
