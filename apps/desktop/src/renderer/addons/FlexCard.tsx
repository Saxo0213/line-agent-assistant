import { FlexCardSchema, supportsFlexHeading, type MessageContent } from '@line-agent/contracts';
import './flex-card.css';

export function FlexCard({ content }: { content: Extract<MessageContent, { type: 'rich' }> }) {
  if (!content.cards || !supportsFlexHeading(content.altText)) return null;
  const parsed = FlexCardSchema.safeParse(content.cards);
  if (!parsed.success) return null;
  return <div className="flex-card-details">
    {parsed.data.map((lines, index) => <div key={index} className="flex-card-bubble">
      {lines.map(({ text, bold }, line) => bold
        ? <strong key={line}>{text}</strong>
        : <span key={line}>{text}</span>)}
    </div>)}
  </div>;
}
