import { STICON_REPLACE_MAX_BYTES, flexCardSchemaForHeading } from '@line-agent/contracts';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Read only the text boxes in a bounded, standard Flex bubble or carousel.
// Unsupported content retains the original ALT_TEXT-only projection.
export function projectFlexCards(heading: string | null, value: unknown) {
  const schema = flexCardSchemaForHeading(heading);
  if (!schema) return {};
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
    if (!record(bubble) || bubble.type !== 'bubble') return {};
    const lines: { text: string; bold: boolean }[] = [];
    function box(node: unknown, depth: number): boolean {
      if (!record(node) || node.type !== 'box' || depth > 5 || !Array.isArray(node.contents)) return false;
      for (const child of node.contents) {
        if (--budget < 0 || !record(child)) return false;
        if (child.type === 'box') {
          if (!box(child, depth + 1)) return false;
        } else if (child.type === 'text') {
          if (lines.length >= 12) return false;
          let text = child.text;
          if (Array.isArray(child.contents) && child.contents.length) {
            // Flex spans replace the parent text. Join before validation so a
            // restricted phrase spread over multiple spans stays protected.
            let joined = '';
            for (const span of child.contents) {
              if (--budget < 0 || !record(span) || span.type !== 'span' || typeof span.text !== 'string' ||
                  joined.length + span.text.length > 256) return false;
              joined += span.text;
            }
            text = joined;
          }
          if (typeof text !== 'string') return false;
          lines.push({ text: text.trim(), bold: child.weight === 'bold' });
        } else if (typeof child.type !== 'string' || !['separator', 'spacer', 'image', 'icon', 'button'].includes(child.type)) return false;
      }
      return true;
    }
    for (const section of [bubble.header, bubble.hero, bubble.body, bubble.footer]) {
      if (section === undefined) continue;
      if (section === bubble.hero && record(section) && (section.type === 'image' || section.type === 'video')) continue;
      if (!box(section, 0)) return {};
    }
    if (!lines.length) return {};
    cards.push(lines);
  }
  const parsed = schema.safeParse(cards);
  return parsed.success ? { cards: parsed.data } : {};
}
