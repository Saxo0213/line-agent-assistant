import { describe, expect, it } from 'vitest';
import { normalizeSquareEvents } from './square-normalizer.js';

const CHAT = `m${'a'.repeat(32)}`;
const MEMBER = `p${'b'.repeat(32)}`;
const context = { accountId: 'account-A' };

function message(id: string, overrides: Record<string, unknown> = {}) {
  return { from: MEMBER, to: CHAT, toType: 4, id, createdTime: 1_700_000_000_000n, contentType: 0, text: `text ${id}`,
    contentMetadata: {}, ...overrides };
}
function event(type: number, key: string, id: string, body: Record<string, unknown> = {}, messageOverrides: Record<string, unknown> = {},
  squareMessage: Record<string, unknown> = {}) {
  return { type, createdTime: 1n, syncToken: 'token', payload: { [key]: { squareChatMid: CHAT, senderDisplayName: 'Alice',
    squareMessage: { message: message(id, messageOverrides), ...squareMessage }, ...body } } };
}

describe('normalizeSquareEvents', () => {
  it('maps a received message to a community envelope with Talk-shaped raw', () => {
    const { envelopes, counts } = normalizeSquareEvents([event(0, 'receiveMessage', '100')], context);
    expect(counts).toMatchObject({ events: 1, ignored: 0, thread: 0, duplicate: 0, invalid: 0 });
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]).toMatchObject({
      eventId: '100', accountId: 'account-A', chatId: CHAT, chatType: 'community', senderId: MEMBER, senderName: 'Alice',
      messageId: '100', kind: 'text', text: 'text 100', replyToMessageId: null,
      ingestion: { source: 'live', cursor: null }, occurredAt: new Date(1_700_000_000_000).toISOString(), attachments: [],
    });
    expect(envelopes[0]!.raw).toMatchObject({ message: { id: '100', from: MEMBER, createdTime: '1700000000000', text: 'text 100' },
      square: { eventType: 'RECEIVE_MESSAGE', own: false } });
  });

  it('uses the ingestion source of the context, live by default', () => {
    expect(normalizeSquareEvents([event(0, 'receiveMessage', '90')], context).envelopes[0]!.ingestion).toEqual({ source: 'live', cursor: null });
    expect(normalizeSquareEvents([event(0, 'receiveMessage', '90')], { ...context, source: 'history' }).envelopes[0]!.ingestion)
      .toEqual({ source: 'history', cursor: null });
  });

  it('marks only a sent message as own', () => {
    const { envelopes } = normalizeSquareEvents([event(1, 'sendMessage', '101'), event(29, 'notificationMessage', '102')], context);
    expect(envelopes.map((item) => (item.raw as { square: unknown }).square)).toEqual([
      { eventType: 'SEND_MESSAGE', own: true }, { eventType: 'NOTIFICATION_MESSAGE', own: false }]);
  });

  it('builds an attachment and mentions with the Talk helper code', () => {
    const mention = JSON.stringify({ MENTIONEES: [{ S: '0', E: '5', M: MEMBER }] });
    const { envelopes } = normalizeSquareEvents([
      event(0, 'receiveMessage', '110', {}, { contentType: 1, text: null, contentMetadata: { FILE_NAME: 'a.png' } }),
      event(0, 'receiveMessage', '111', {}, { text: 'hello world', contentMetadata: { MENTION: mention } }),
    ], context);
    expect(envelopes[0]).toMatchObject({ kind: 'image', attachments: [{ id: '110', kind: 'image', name: 'a.png' }] });
    expect(envelopes[1]).toMatchObject({ mentionIds: [MEMBER], mentionRanges: [{ start: 0, end: 5, userId: MEMBER }] });
  });

  it('skips thread messages by event thread MID and by thread info', () => {
    const { envelopes, counts } = normalizeSquareEvents([
      event(0, 'receiveMessage', '120', { threadMid: 't1' }),
      event(29, 'notificationMessage', '121', {}, {}, { threadInfo: { chatThreadMid: 't2', threadRoot: false } }),
      event(0, 'receiveMessage', '122'),
    ], context);
    expect(envelopes.map((item) => item.messageId)).toEqual(['122']);
    expect(counts.thread).toBe(2);
  });

  it('maps event 54 to a thread envelope: thread MID as chat, community chat as parent', () => {
    const THREAD = 'thread-mid-1';
    const mention = JSON.stringify({ MENTIONEES: [{ S: '0', E: '5', M: MEMBER }] });
    const threadEvent = (id: string, body: Record<string, unknown>, messageOverrides: Record<string, unknown> = {}) => ({
      type: 54, createdTime: 1n, syncToken: 'token', payload: { notificationThreadMessage: { threadMid: THREAD, chatMid: CHAT,
        senderDisplayName: 'Alice', squareMessage: { message: message(id, { toType: 5, ...messageOverrides }),
          threadInfo: { chatThreadMid: THREAD, threadRoot: false } }, ...body } } });
    const { envelopes, counts } = normalizeSquareEvents([
      threadEvent('300', {}, { text: 'hello world', contentMetadata: { MENTION: mention } }),
      threadEvent('301', { threadMid: undefined }),
      threadEvent('302', { chatMid: undefined }),
      { type: 'NOTIFICATION_THREAD_MESSAGE', payload: { notificationThreadMessage: { threadMid: THREAD, chatMid: CHAT,
        squareMessage: { message: message('303') } } } },
    ], context);
    expect(counts).toMatchObject({ events: 4, thread: 0, invalid: 0 });
    expect(envelopes.map((item) => item.messageId)).toEqual(['300', '301', '302', '303']);
    expect(envelopes[0]).toMatchObject({ chatType: 'thread', chatId: THREAD, parentChatId: CHAT, senderId: MEMBER, senderName: 'Alice',
      mentionIds: [MEMBER], mentionRanges: [{ start: 0, end: 5, userId: MEMBER }] });
    expect((envelopes[0]!.raw as { square: unknown }).square).toEqual({ eventType: 'NOTIFICATION_THREAD_MESSAGE', own: false });
    // The thread MID falls back to threadInfo; the community chat falls back to message.to.
    expect(envelopes[1]).toMatchObject({ chatId: THREAD, parentChatId: CHAT });
    expect(envelopes[2]).toMatchObject({ chatId: THREAD, parentChatId: CHAT });
  });

  it('marks a thread message as own when its sender is the own member of the community chat', () => {
    const OWN = `p${'c'.repeat(32)}`;
    const threadEvent = (id: string, from: string, chatMid = CHAT) => ({ type: 54, payload: { notificationThreadMessage: { threadMid: 'thread-mid-1', chatMid,
      senderDisplayName: 'Agent', squareMessage: { message: message(id, { from, to: chatMid, toType: 5 }) } } } });
    const ownMemberOf = (chatId: string) => chatId === CHAT ? OWN : undefined;
    const { envelopes } = normalizeSquareEvents([threadEvent('400', OWN), threadEvent('401', MEMBER), threadEvent('402', OWN, `m${'d'.repeat(32)}`)],
      { ...context, ownMemberOf });
    expect(envelopes.map((item) => (item.raw as { square: { own: boolean } }).square.own)).toEqual([true, false, false]);
    // Without the own member (not read yet) nothing is own; a community SEND_MESSAGE stays own as before.
    expect((normalizeSquareEvents([threadEvent('403', OWN)], context).envelopes[0]!.raw as { square: { own: boolean } }).square.own).toBe(false);
    const community = normalizeSquareEvents([event(0, 'receiveMessage', '404', {}, { from: OWN })], { ...context, ownMemberOf });
    expect((community.envelopes[0]!.raw as { square: { own: boolean } }).square.own).toBe(false);
  });

  it('drops an event 54 without a thread MID or without a community chat', () => {
    const bare = (body: Record<string, unknown>, to: string | undefined) => ({ type: 54, payload: { notificationThreadMessage: { ...body,
      squareMessage: { message: message('310', { to }) } } } });
    const { envelopes, counts } = normalizeSquareEvents([bare({ chatMid: CHAT }, CHAT), bare({ threadMid: 't', chatMid: CHAT }, CHAT),
      bare({ threadMid: 't' }, undefined), bare({ threadMid: CHAT, chatMid: CHAT }, CHAT)], context);
    expect(envelopes.map((item) => item.chatId)).toEqual(['t']);
    // No thread MID, no community chat, and a thread MID equal to the community chat are three invalid events.
    expect(counts.invalid).toBe(3);
  });

  it('gives one envelope per message id and keeps the own copy', () => {
    const { envelopes, counts } = normalizeSquareEvents([
      event(29, 'notificationMessage', '130'), event(0, 'receiveMessage', '130'), event(1, 'sendMessage', '130'), event(0, 'receiveMessage', '131'),
    ], context);
    expect(envelopes.map((item) => item.messageId)).toEqual(['130', '131']);
    expect((envelopes[0]!.raw as { square: { own: boolean } }).square.own).toBe(true);
    expect(counts.duplicate).toBe(2);
  });

  it('ignores other event types and drops an invalid envelope', () => {
    const { envelopes, counts } = normalizeSquareEvents([
      { type: 6, payload: {} },
      event(0, 'receiveMessage', '140', { squareChatMid: 'not-a-chat' }, { to: 'not-a-chat' }),
      event(0, 'receiveMessage', '141', {}, { from: 'not-a-member' }),
      event(0, 'receiveMessage', '142', {}, { id: undefined }),
      'garbage',
      event(0, 'receiveMessage', '143'),
    ], context);
    expect(envelopes.map((item) => item.messageId)).toEqual(['143']);
    expect(counts).toMatchObject({ events: 6, ignored: 2, invalid: 3 });
  });
});
