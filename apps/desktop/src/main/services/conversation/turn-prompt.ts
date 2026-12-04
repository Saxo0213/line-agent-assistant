/** The system line before the messages of a Turn that was made with the mark `stalled` (the person stopped in the middle). */
export const STALLED_TURN_LINE = '[LINEJS: the person stopped in the middle and is silent. Answer the clear parts now. Ask in one short line for the missing part. Keep the reply short.]';

/** The first line of the prompt of a REPLAN generation. */
export const REPLAN_LINE = '[LINEJS: the person changed the request during your reply]';
/** The title of the block of the parts that LINE already got in this job. */
export const SENT_PARTS_TITLE = 'Sent parts (do not repeat):';
export const ANSWERED_POINTS_TITLE = 'Answered points:';
export const TOOL_ACTIONS_TITLE = 'Tool actions already done in this job:';
/** Limits of the REPLAN blocks: the most entries of a block and the most characters of one entry. */
export const REPLAN_BLOCK_LIMITS = { entries: 30, chars: 1000 } as const;

const clip = (text: string): string => {
  const flat = text.trim();
  return flat.length <= REPLAN_BLOCK_LIMITS.chars ? flat : `${flat.slice(0, REPLAN_BLOCK_LIMITS.chars)}...`;
};

const block = (title: string, entries: readonly string[]): string => {
  const kept = entries.map(clip).filter((entry) => entry.length > 0).slice(-REPLAN_BLOCK_LIMITS.entries);
  return kept.length === 0 ? '' : `\n\n${title}\n${kept.map((entry, index) => `${index + 1}. ${entry}`).join('\n')}`;
};

/**
 * The prompt text of a REPLAN generation (the person changed the request while the Agent replied). `turnText` is the whole Turn in message order
 * (renderTurnPrompt, including the new messages). A block with no entry is left out. The blocks:
 * the parts that went out in this job, the points of the reply list that have an answer, and the tool actions that the job did.
 */
export function renderReplanPrompt(input: { turnText: string; sentParts: readonly string[]; answeredPoints: readonly string[]; toolActions: readonly string[] }): string {
  return `${REPLAN_LINE}\n${input.turnText}${block(SENT_PARTS_TITLE, input.sentParts)}${block(ANSWERED_POINTS_TITLE, input.answeredPoints)}${block(TOOL_ACTIONS_TITLE, input.toolActions)}`;
}

/** One message of a Turn, as the prompt needs it. */
export interface TurnPromptMessage {
  kind: string;
  text: string | null;
  /** The file name of the attachment, if the message has one. */
  attachmentName?: string | null;
  /** The message id. When set, the line starts with `[#xxxxxx]` (the last 6 characters), the id that reply_item takes in `replyTo`. */
  id?: string;
  /** The local paths of the copied attachments (a steered message). They follow the marker on the same line. */
  attachmentPaths?: readonly string[];
}

/** The mark at the start of a message line: the short id of the message. */
export const SHORT_MESSAGE_ID_LENGTH = 6;
export const shortMessageId = (messageId: string): string => messageId.slice(-SHORT_MESSAGE_ID_LENGTH);
export const messageMark = (id: string): string => `[#${shortMessageId(id)}] `;

const MARKERS: Readonly<Record<string, string>> = {
  image: '[圖片]',
  video: '[影片]',
  audio: '[語音]',
  sticker: '[貼圖]',
  location: '[位置]',
};

const lineOf = (message: TurnPromptMessage): string => {
  if (message.kind === 'text') return message.text ?? '';
  // A contact message carries its contact card line as text.
  if (message.kind === 'contact' && message.text) return message.text;
  if (message.kind === 'file') return message.attachmentName ? `[檔案 ${message.attachmentName}]` : '[檔案]';
  return MARKERS[message.kind] ?? `[${message.kind}]`;
};

/**
 * The text version of a Turn: one line per message, in the given order. Text is its text. Other kinds are a marker.
 * A text message with no text adds no line. A stalled Turn starts with the stalled system line.
 */
export function renderTurnPrompt(messages: readonly TurnPromptMessage[], options: { stalled?: boolean } = {}): string {
  const lines = messages.map((message) => ({ message, line: lineOf(message) })).filter((entry) => entry.line.length > 0)
    .map(({ message, line }) => (message.id ? messageMark(message.id) : '') + line + (message.attachmentPaths?.length ? ` ${message.attachmentPaths.join(' ')}` : ''));
  if (options.stalled === true) lines.unshift(STALLED_TURN_LINE);
  return lines.join('\n');
}
