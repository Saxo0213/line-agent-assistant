import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { parseEncryptedAccessToken, validateAttachmentMessage, type AttachmentDownloadIdentity } from './attachment-download.js';
import { normalizeOperation } from './normalizer.js';

describe('encrypted OBS access token', () => {
  it('extracts a bounded header-safe token while treating expiry as an optional cache hint', () => {
    expect(parseEncryptedAccessToken('3600\u001eOBS_token-123')).toBe('OBS_token-123');
    expect(parseEncryptedAccessToken('86401\u001etoken')).toBe('token');
    expect(parseEncryptedAccessToken('0\u001etoken')).toBe('token');
    expect(parseEncryptedAccessToken('unknown-expiry\u001etoken')).toBe('token');
  });

  it.each([
    '', 'token-without-expiry', '3600 token', '\u001e',
    '1\u001e', '1\u001etwo\u001eseparators', '1\u001ebad\rtoken',
  ])('rejects malformed or unsafe token response %# before OBS use', (value) => {
    expect(() => parseEncryptedAccessToken(value)).toThrow();
  });
});

describe('native LINE destination type binding', () => {
  const ownMid = `u${'a'.repeat(32)}`;
  const peerMid = `u${'b'.repeat(32)}`;
  const base = { id: '9', contentType: 1, contentMetadata: { OID: 'OID_123', SID: 'emi' },
    chunks: [{ encoding: 'base64', data: 'AQ==' }] };
  const direct: AttachmentDownloadIdentity = { accountId: 'a', chatType: 'direct', chatId: peerMid,
    ownMid, messageId: '9', kind: 'image', externalAttachmentId: 'OID_123' };
  it.each([
    ['image', 'IMAGE', 1, 'emi'], ['video', 'VIDEO', 2, 'emv'],
    ['audio', 'AUDIO', 3, 'ema'], ['file', 'FILE', 14, 'emf'],
  ] as const)('accepts only pinned %s string/numeric content enums with either archived row identity', (kind, name, numeric, sid) => {
    for (const contentType of [name, numeric]) for (const externalAttachmentId of ['9', 'OID_123']) {
      const message = { ...base, from: peerMid, to: ownMid, toType: 'USER', contentType,
        contentMetadata: { OID: 'OID_123', SID: sid } };
      expect(validateAttachmentMessage(message, { ...direct, kind, externalAttachmentId }, 1024).oid).toBe('OID_123');
    }
  });
  it.each([
    { ...base, from: peerMid, to: ownMid, toType: 0 },
    { ...base, from: ownMid, to: peerMid, toType: 0 },
  ])('accepts incoming/outgoing direct message only when native toType is 0', (message) => {
    expect(validateAttachmentMessage(message as never, direct, 1024).encrypted).toBe(true);
  });
  it.each([undefined, 1, 2, 3, '0'])('rejects invalid direct toType %s', (toType) => {
    const message = { ...base, from: peerMid, to: ownMid, ...(toType === undefined ? {} : { toType }) };
    expect(() => validateAttachmentMessage(message as never, direct, 1024)).toThrow();
  });
  it('requires group type 2 and room type 1 while rejecting mismatched destinations', () => {
    const group: AttachmentDownloadIdentity = { ...direct, chatType: 'group', chatId: `c${'c'.repeat(32)}` };
    const message = { ...base, from: peerMid, to: group.chatId, toType: 2 };
    expect(validateAttachmentMessage(message as never, group, 1024).encrypted).toBe(true);
    for (const invalid of [undefined, 0, 1, 3, '2']) {
      const candidate = { ...message, ...(invalid === undefined ? { toType: undefined } : { toType: invalid }) };
      expect(() => validateAttachmentMessage(candidate as never, group, 1024)).toThrow();
    }
    const roomId = `r${'d'.repeat(32)}`;
    const room = { ...message, to: roomId, toType: 1 };
    expect(validateAttachmentMessage(room as never, { ...group, chatType: 'room', chatId: roomId }, 1024).encrypted).toBe(true);
    expect(() => validateAttachmentMessage({ ...room, toType: 2 } as never, { ...group, chatType: 'room', chatId: roomId }, 1024)).toThrow();
  });

  it('restores normalized native strings as exact UTF-8 bytes and accepts bounded legacy strings', () => {
    const nativeText = '\0鍵🙂';
    const envelope = normalizeOperation({ revision: 9, type: 26, message: {
      id: '9', from: peerMid, to: ownMid, toType: 0, contentType: 'IMAGE',
      contentMetadata: { OID: 'OID_123', SID: 'emi' }, chunks: [nativeText, 'ABCD'],
    } }, { accountId: 'a', ownMid, source: 'live', cursor: null });
    const stored = JSON.parse(JSON.stringify(envelope.raw)).message;
    const restored = validateAttachmentMessage(stored, direct, 1024).message.chunks as Uint8Array[];
    expect(Array.from(restored[0]!)).toEqual(Array.from(Buffer.from(nativeText, 'utf8')));
    expect(Array.from(restored[1]!)).toEqual(Array.from(Buffer.from('ABCD', 'utf8')));

    const legacy = validateAttachmentMessage({ ...base, from: peerMid, to: ownMid, toType: 0,
      chunks: ['ABCD', { encoding: 'base64', data: 'AQ==' }] } as never, direct, 1024);
    expect(legacy.message.chunks).toEqual(['ABCD', new Uint8Array([1])]);
  });

  describe('community', () => {
    const chatId = `m${'e'.repeat(32)}`;
    const member = `p${'f'.repeat(32)}`;
    const community: AttachmentDownloadIdentity = { accountId: 'a', chatType: 'community', chatId,
      ownMid: '', messageId: '9', kind: 'file', externalAttachmentId: '9' };
    const plain = { id: '9', from: member, to: chatId, toType: 4, contentType: 14, contentMetadata: { FILE_SIZE: '3' } };
    it.each([4, 'SQUARE_CHAT'])('accepts a plain community file with toType %s and no u... own MID', (toType) => {
      const parsed = validateAttachmentMessage({ ...plain, toType } as never, community, 1024);
      expect(parsed.encrypted).toBe(false);
      expect(parsed.oid).toBe('9');
    });
    it.each([
      ['wrong toType', { toType: 0 }], ['no toType', { toType: undefined }], ['Talk sender', { from: `u${'a'.repeat(32)}` }],
      ['other chat', { to: `m${'1'.repeat(32)}` }], ['DOWNLOAD_URL', { contentMetadata: { DOWNLOAD_URL: 'https://example.invalid/x' } }],
      ['encrypted', { contentMetadata: { OID: 'OID_123', SID: 'emf' }, chunks: [{ encoding: 'base64', data: 'AQ==' }] }],
    ])('refuses a community message with %s', (_name, change) => {
      expect(() => validateAttachmentMessage({ ...plain, ...change } as never, community, 1024)).toThrow();
    });
  });

  it('counts legacy string chunks by UTF-8 bytes and rejects empty, oversized, and invalid mixed chunks', () => {
    const valid = { ...base, from: peerMid, to: ownMid, toType: 0 };
    expect(() => validateAttachmentMessage({ ...valid, chunks: ['鍵'.repeat(13)] } as never, direct, 4)).toThrow();
    expect(() => validateAttachmentMessage({ ...valid, chunks: [''] } as never, direct, 1024)).toThrow();
    expect(() => validateAttachmentMessage({ ...valid, chunks: ['ABCD', { nope: true }] } as never, direct, 1024)).toThrow();
    expect(() => validateAttachmentMessage({ ...valid, chunks: [{ encoding: 'invalid-native-chunks', reason: 'limit' }] } as never,
      direct, 1024)).toThrow();
  });
});

