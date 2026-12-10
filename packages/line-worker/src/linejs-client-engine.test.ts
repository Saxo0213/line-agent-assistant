import { afterEach, describe, expect, it, vi } from 'vitest';
import { BaseClient } from '@evex/linejs/base';
import { Protocols } from '@evex/linejs/thrift';
import { createLinejsClientEngine, type LinejsClientEngineOptions } from './linejs-client-engine.js';
import { EffectDeniedError } from './mutation-gate.js';

const lease = { accountId: 'account-A', workerInstanceId: 'worker-1', controlEpoch: 7 };
const OWN = `u${'a'.repeat(32)}`;
const PEER = `u${'b'.repeat(32)}`;
const GROUP = `c${'c'.repeat(32)}`;
const TOKEN = 'opaque-test-token';
const cursor = { version: 1 as const, revision: '10', globalRev: '20', individualRev: '30' };

type Called = { method: string; data: Record<string, any>; path: string; token: string | null };
const thrift = new BaseClient({ device: 'DESKTOPWIN' }).thrift;

/** A linejs-shaped REPLY for `method`. `fields` is the linejs writeThrift field list of the result struct. */
function reply(method: string, fields: unknown[]): Response {
  const body = Buffer.from(thrift.writeThrift(fields as never, method, Protocols[4]!));
  body[1] = 0x41; // Compact protocol version 1 with a REPLY message type.
  return new Response(body);
}
const success = (method: string, struct: unknown[] = []) => reply(method, [[12, 0, struct]]);
const exception = (method: string, code: number) => reply(method, [[12, 1, [[8, 1, code], [11, 2, 'private text']]]]);

function engine(handler: (call: Called) => Response | Promise<Response>, extra: Partial<LinejsClientEngineOptions> = {}) {
  const calls: Called[] = [];
  const fetch = async (request: Request): Promise<Response> => {
    const parsed = thrift.readThrift(new Uint8Array(await request.arrayBuffer()), Protocols[4]!);
    const call = { method: parsed._info.fname, data: parsed.data as Record<string, any>,
      path: new URL(request.url).pathname, token: request.headers.get('x-line-access') };
    calls.push(call);
    return await handler(call);
  };
  const instance = createLinejsClientEngine({ ...lease, mode: 'ACTIVE_CONTROL', fetch, syncWaitMs: 2_000, ...extra });
  return { instance, calls };
}
const profileReply = () => success('getProfile', [[11, 1, OWN], [11, 20, 'Agent']]);

afterEach(() => { vi.restoreAllMocks(); });

describe('linejs client engine', () => {
  it('emits the QR and PIN events of linejs and returns the profile that linejs loaded', async () => {
    const { Login } = await import(new URL('../../../node_modules/@evex/linejs/base/login/mod.js', import.meta.url).href) as {
      Login: { prototype: { withQrCode: (...args: any[]) => Promise<void> } };
    };
    vi.spyOn(Login.prototype, 'withQrCode').mockImplementation(async function (this: { client: BaseClient }) {
      this.client.emit('qrcall', 'https://line.me/R/au/q/test');
      this.client.emit('pincall', '123456');
      this.client.emit('update:qrcert', 'cert-1');
      this.client.emit('update:authtoken', TOKEN);
      this.client.authToken = TOKEN;
    });
    const { instance, calls } = engine(() => profileReply());
    const events: [string, unknown][] = [];
    for (const name of ['qr', 'pin', 'token', 'qrCert'] as const) instance.on(name, (value) => events.push([name, value]));
    const identity = await instance.loginQr();
    expect(events).toEqual([['qr', 'https://line.me/R/au/q/test'], ['pin', '123456'], ['qrCert', 'cert-1'], ['token', TOKEN]]);
    expect(identity).toMatchObject({ ownMid: OWN, displayName: 'Agent' });
    expect(calls.map((call) => call.method)).toEqual(['getProfile']);
    instance.revoke();
  });

  it('logs in with a saved token through the linejs auth token flow', async () => {
    const { instance, calls } = engine(() => profileReply());
    const storage = vi.fn();
    instance.on('storage', storage);
    await instance.installSecrets({ token: TOKEN, qrCert: 'cert', e2eeStorage: { keep: 'me' } });
    expect(storage).not.toHaveBeenCalled();
    const identity = await instance.loginToken(TOKEN);
    expect(identity).toMatchObject({ ownMid: OWN, displayName: 'Agent' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'getProfile', path: '/S4', token: TOKEN });
    instance.revoke();
  });

  describe('token refresh', () => {
    async function authSpy() {
      const { AuthService } = await import(new URL('../../../node_modules/@evex/linejs/base/service/auth/mod.js', import.meta.url).href) as {
        AuthService: { prototype: Record<string, (...args: any[]) => Promise<unknown>> };
      };
      return vi.spyOn(AuthService.prototype, 'refresh');
    }
    const nowSeconds = () => Math.floor(Date.now() / 1000);
    const refreshed = () => ({ accessToken: 'new-token', refreshToken: 'r2', tokenIssueTimeEpochSec: nowSeconds(), durationUntilRefreshInSec: 3600 });

    it('refreshes an expired token before the login and logs in with the new token', async () => {
      const refresh = (await authSpy()).mockResolvedValue(refreshed());
      const { instance, calls } = engine(() => profileReply());
      const credentials = vi.fn();
      instance.on('credentials', credentials);
      await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: { refreshToken: 'r1', expire: nowSeconds() - 10 } });
      await instance.loginToken(TOKEN);
      expect(refresh).toHaveBeenCalledOnce();
      expect(calls[0]).toMatchObject({ method: 'getProfile', token: 'new-token' });
      expect(credentials).toHaveBeenCalledWith(expect.objectContaining({ token: 'new-token' }));
      instance.revoke();
    });

    it('does not refresh a token that has not expired', async () => {
      const refresh = (await authSpy()).mockResolvedValue(refreshed());
      const { instance, calls } = engine(() => profileReply());
      await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: { refreshToken: 'r1', expire: nowSeconds() + 3600 } });
      await instance.loginToken(TOKEN);
      expect(refresh).not.toHaveBeenCalled();
      expect(calls[0]).toMatchObject({ token: TOKEN });
      instance.revoke();
    });

    it('refreshes at the stored expiry time and persists the new credentials', async () => {
      const refresh = (await authSpy()).mockResolvedValue(refreshed());
      const { instance } = engine(() => profileReply());
      const credentials = vi.fn();
      instance.on('credentials', credentials);
      await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: { refreshToken: 'r1', expire: nowSeconds() + 1 } });
      await vi.waitFor(() => expect(credentials).toHaveBeenCalledWith(expect.objectContaining({ token: 'new-token' })), { timeout: 3_000 });
      expect(refresh).toHaveBeenCalledOnce();
      instance.revoke();
    });

    it('emits refreshFailure when the scheduled refresh fails', async () => {
      (await authSpy()).mockRejectedValue(new Error('network down'));
      const { instance } = engine(() => profileReply());
      const failure = vi.fn();
      instance.on('refreshFailure', failure);
      await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: { refreshToken: 'r1', expire: nowSeconds() + 1 } });
      await vi.waitFor(() => expect(failure).toHaveBeenCalledWith({ code: 'LINE_TOKEN_REFRESH_FAILED' }), { timeout: 3_000 });
      instance.revoke();
    });
  });

  it('labels each linejs request for the traffic log with its method name', async () => {
    const { trafficLabel } = await import('./traffic-log.js');
    const labels: (string | undefined)[] = [];
    const { instance } = engine(() => { labels.push(trafficLabel.getStore()); return profileReply(); });
    await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
    await instance.refreshOwnProfile();
    expect(labels).toEqual(['getProfile']);
    instance.revoke();
  });

  describe('receive', () => {
    async function listening() {
      const { Polling } = await import(new URL('../../../node_modules/@evex/linejs/base/polling/mod.js', import.meta.url).href) as {
        Polling: { prototype: { initLegyPusher: (...args: any[]) => Promise<void> } };
      };
      const state: { base?: BaseClient; startCursor?: unknown; starts: number } = { starts: 0 };
      vi.spyOn(Polling.prototype, 'initLegyPusher').mockImplementation(async function (this: { client: BaseClient }) {
        state.base = this.client;
        state.starts += 1;
        state.startCursor = { ...this.client.poll.sync.talk };
      });
      return state;
    }

    it('starts listening from the given cursor and returns the queued operations with cursorAfter', async () => {
      const state = await listening();
      const { instance, calls } = engine(() => profileReply());
      const message = { from: PEER, to: OWN, toType: 'USER', id: '501', contentType: 'NONE', contentMetadata: {}, text: 'hello' };
      const pending = instance.sync(cursor);
      await vi.waitFor(() => expect(state.base).toBeDefined());
      expect(state.startCursor).toEqual({ revision: 10n, globalRev: 20n, individualRev: 30n });
      const base = state.base!;
      base.poll.sync.talk = { revision: 41n, globalRev: 22n, individualRev: 33n };
      base.push.opStream.enqueue({ revision: 40, type: 'NOTIFIED_DESTROY_MESSAGE', param1: GROUP, param2: '777', createdTime: 1_700_000_000_000 } as never);
      base.push.opStream.enqueue({ revision: 41, type: 'RECEIVE_MESSAGE', message } as never);
      const result = await pending;
      expect(result.operations).toEqual([{ revision: 41, type: 'RECEIVE_MESSAGE', message }]);
      expect(result.unsends).toEqual([{ chatId: GROUP, messageId: '777', kind: 'notified', observedAt: '2023-11-14T22:13:20.000Z' }]);
      expect(result.cursorAfter).toEqual({ version: 1, revision: '41', globalRev: '22', individualRev: '33' });
      expect(result.rawOperationCount).toBe(2);
      // A second call does not start a second listener and does not reset the cursor.
      base.poll.sync.talk = { revision: 50n, globalRev: 22n, individualRev: 33n };
      base.push.opStream.enqueue({ revision: 50, type: 'NOTIFIED_READ_MESSAGE', param1: GROUP, param2: PEER, param3: '501', createdTime: 1_700_000_001_000 } as never);
      const second = await instance.sync(cursor);
      expect(state.starts).toBe(1);
      expect(second.operations).toEqual([]);
      expect(second.readReceipts).toEqual([{ chatId: GROUP, readerMid: PEER, messageId: '501', readAt: '2023-11-14T22:13:21.000Z' }]);
      expect(second.cursorAfter.revision).toBe('50');
      expect(calls).toHaveLength(0);
      instance.revoke();
    });

    it('returns at most 100 operations per call after an offline backlog and keeps the event revisions behind until the queue is empty', async () => {
      const state = await listening();
      const { instance } = engine(() => profileReply());
      const first = instance.sync(cursor);
      await vi.waitFor(() => expect(state.base).toBeDefined());
      const base = state.base!;
      const read = (revision: number) => ({ revision, type: 'NOTIFIED_READ_MESSAGE', param1: GROUP, param2: PEER, param3: '501', createdTime: 1_700_000_000_000 });
      base.poll.sync.talk = { revision: 5n, globalRev: 21n, individualRev: 31n };
      base.push.opStream.enqueue(read(5) as never);
      await first;
      base.poll.sync.talk = { revision: 160n, globalRev: 22n, individualRev: 33n };
      for (let revision = 10; revision < 160; revision += 1) base.push.opStream.enqueue(read(revision) as never);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const batch1 = await instance.sync(cursor);
      expect(batch1.rawOperationCount).toBe(100);
      expect(batch1.cursorAfter).toEqual({ version: 1, revision: '109', globalRev: '21', individualRev: '31' });
      const batch2 = await instance.sync(cursor);
      expect(batch2.rawOperationCount).toBe(50);
      expect(batch2.cursorAfter).toEqual({ version: 1, revision: '160', globalRev: '22', individualRev: '33' });
      instance.revoke();
    });
  });

  describe('writes', () => {
    async function talkSpies() {
      const { TalkService } = await import(new URL('../../../node_modules/@evex/linejs/base/service/talk/mod.js', import.meta.url).href) as {
        TalkService: { prototype: Record<string, (...args: any[]) => Promise<unknown>> };
      };
      const sendMessage = vi.spyOn(TalkService.prototype, 'sendMessage').mockResolvedValue({ id: '9001', to: GROUP, contentMetadata: {} });
      const getChats = vi.spyOn(TalkService.prototype, 'getChats').mockResolvedValue({ chats: [{ chatMid: GROUP, chatName: 'Group' }] });
      return { sendMessage, getChats };
    }

    it('sends to a group with the base sendMessage call of Chat.sendMessage, returns its id and decrypts nothing', async () => {
      const { sendMessage, getChats } = await talkSpies();
      const { E2EE } = await import(new URL('../../../node_modules/@evex/linejs/base/e2ee/mod.js', import.meta.url).href) as {
        E2EE: { prototype: Record<string, (...args: any[]) => unknown> };
      };
      const decrypt = vi.spyOn(E2EE.prototype, 'decryptE2EEMessage').mockRejectedValue(new Error('decrypt must not run'));
      const { instance, calls } = engine(() => profileReply());
      const result = await instance.send({ chatType: 'group', chatId: GROUP }, 'hi @x', '444', lease, false,
        [{ start: 3, end: 5, userId: PEER }]);
      expect(result).toEqual({ messageId: '9001' });
      expect(getChats).not.toHaveBeenCalled();
      expect(decrypt).not.toHaveBeenCalled();
      expect(sendMessage).toHaveBeenCalledOnce();
      expect(sendMessage.mock.calls[0]![0]).toEqual({ to: GROUP, text: 'hi @x', e2ee: true, relatedMessageId: '444',
        contentMetadata: { MENTION: JSON.stringify({ MENTIONEES: [{ S: '3', E: '5', M: PEER }] }) } });
      expect(calls).toHaveLength(0);
    });

    it('sends to a direct chat by any user MID with the linejs CLI chats send call', async () => {
      const { sendMessage, getChats } = await talkSpies();
      const { instance } = engine(() => profileReply());
      const result = await instance.send({ chatType: 'direct', chatId: PEER }, 'hello', null, lease);
      expect(result).toEqual({ messageId: '9001' });
      expect(getChats).not.toHaveBeenCalled();
      expect(sendMessage).toHaveBeenCalledOnce();
      expect(sendMessage.mock.calls[0]![0]).toEqual({ to: PEER, text: 'hello', e2ee: true });
    });

    describe('community (Square)', () => {
      const SQUARE_CHAT = `m${'d'.repeat(32)}`;
      const MEMBER = `p${'e'.repeat(32)}`;
      const community = { chatType: 'community' as const, chatId: SQUARE_CHAT };
      async function squareSpies() {
        const { SquareService } = await import(new URL('../../../node_modules/@evex/linejs/base/service/square/mod.js', import.meta.url).href) as {
          SquareService: { prototype: Record<string, (...args: any[]) => Promise<unknown>> };
        };
        const { LineObs: Obs } = await import(new URL('../../../node_modules/@evex/linejs/base/obs/mod.js', import.meta.url).href) as {
          LineObs: { prototype: Record<string, (...args: any[]) => Promise<unknown>> };
        };
        return {
          sendMessage: vi.spyOn(SquareService.prototype, 'sendMessage').mockResolvedValue({ createdSquareMessage: { message: { id: '7001' } } }),
          unsendMessage: vi.spyOn(SquareService.prototype, 'unsendMessage').mockResolvedValue({}),
          reactToMessage: vi.spyOn(SquareService.prototype, 'reactToMessage').mockResolvedValue({}),
          getSquareChat: vi.spyOn(SquareService.prototype, 'getSquareChat').mockResolvedValue({
            squareChat: { name: 'Synthetic Community', squareMid: `s${'f'.repeat(32)}` }, squareChatMember: { squareMemberMid: MEMBER } }),
          uploadObjTalk: vi.spyOn(Obs.prototype, 'uploadObjTalk').mockResolvedValue({ objId: 'obj-1', objHash: 'hash', headers: new Headers() }),
        };
      }

      it('sends text with a reply and a p... mention through base square.sendMessage, and returns the Square message id', async () => {
        const spies = await squareSpies();
        const { instance, calls } = engine(() => profileReply());
        const result = await instance.send(community, 'hi @x', '4001', lease, false, [{ start: 3, end: 5, userId: MEMBER }]);
        expect(result).toEqual({ messageId: '7001' });
        expect(spies.sendMessage).toHaveBeenCalledOnce();
        expect(spies.sendMessage.mock.calls[0]![0]).toEqual({ squareChatMid: SQUARE_CHAT, text: 'hi @x', relatedMessageId: '4001',
          contentMetadata: { MENTION: JSON.stringify({ MENTIONEES: [{ S: '3', E: '5', M: MEMBER }] }) } });
        expect(calls).toHaveLength(0);
        // A Talk user MID is not a community mention, and a Square MID is not a Talk mention.
        await expect(instance.send(community, 'hi @x', null, lease, false, [{ start: 3, end: 5, userId: PEER }])).rejects.toBeInstanceOf(EffectDeniedError);
        await expect(instance.send({ chatType: 'group', chatId: GROUP }, 'hi @x', null, lease, false, [{ start: 3, end: 5, userId: MEMBER }]))
          .rejects.toBeInstanceOf(EffectDeniedError);
        expect(spies.sendMessage).toHaveBeenCalledOnce();
      });

      it('treats a send reply without a message id as an error, so the outcome stays unknown', async () => {
        const spies = await squareSpies();
        spies.sendMessage.mockResolvedValue({});
        const { instance } = engine(() => profileReply());
        await expect(instance.send(community, 'x', null, lease)).rejects.toThrow('no message id');
      });

      it('unsends and reacts through the base square calls and refuses UNDO', async () => {
        const spies = await squareSpies();
        const { instance } = engine(() => profileReply());
        await instance.unsend(community, '7001', lease, MEMBER);
        expect(spies.unsendMessage.mock.calls[0]![0]).toEqual({ messageId: '7001', squareChatMid: SQUARE_CHAT });
        expect(spies.getSquareChat).toHaveBeenCalledOnce();
        // A message of another member, or an unsend without a sender, sends no unsend request.
        await expect(instance.unsend(community, '7002', lease, `p${'9'.repeat(32)}`)).rejects.toBeInstanceOf(EffectDeniedError);
        await expect(instance.unsend(community, '7002', lease)).rejects.toBeInstanceOf(EffectDeniedError);
        expect(spies.unsendMessage).toHaveBeenCalledOnce();
        await instance.react(community, '7001', 'NICE', lease);
        expect(spies.reactToMessage.mock.calls[0]![0]).toEqual({ request: { reqSeq: 0, squareChatMid: SQUARE_CHAT, messageId: '7001', reactionType: 2 } });
        await expect(instance.react(community, '7001', 'UNDO', lease)).rejects.toBeInstanceOf(EffectDeniedError);
        await expect(instance.react(community, '7001', 'BOGUS' as never, lease)).rejects.toBeInstanceOf(EffectDeniedError);
        expect(spies.reactToMessage).toHaveBeenCalledOnce();
      });

      describe('thread', () => {
        const THREAD = 'thread-mid-1';
        const thread = { chatType: 'thread' as const, chatId: THREAD, parentChatId: SQUARE_CHAT };
        async function threadSpy() {
          const { SquareService } = await import(new URL('../../../node_modules/@evex/linejs/base/service/square/mod.js', import.meta.url).href) as {
            SquareService: { prototype: Record<string, (...args: any[]) => Promise<unknown>> };
          };
          return vi.spyOn(SquareService.prototype, 'sendSquareThreadMessage').mockResolvedValue({ createdThreadMessage: { message: { id: '8001' } } });
        }

        it('sends through base square.sendSquareThreadMessage with the thread MID, a reply and a p... mention', async () => {
          const send = await threadSpy();
          const spies = await squareSpies();
          const { instance } = engine(() => profileReply());
          const result = await instance.send(thread, 'hi @x', '4001', lease, false, [{ start: 3, end: 5, userId: MEMBER }]);
          expect(result).toEqual({ messageId: '8001' });
          expect(send).toHaveBeenCalledOnce();
          const request = send.mock.calls[0]![0].request;
          expect(request).toMatchObject({ chatMid: SQUARE_CHAT, threadMid: THREAD, threadMessage: { message: { to: SQUARE_CHAT, text: 'hi @x',
            contentType: 'NONE', toType: 'SQUARE_THREAD', relatedMessageId: '4001', messageRelationType: 'REPLY',
            contentMetadata: { MENTION: JSON.stringify({ MENTIONEES: [{ S: '3', E: '5', M: MEMBER }] }) } } } });
          // A Talk user MID is not a thread mention; the community send call is never used for a thread.
          await expect(instance.send(thread, 'hi @x', null, lease, false, [{ start: 3, end: 5, userId: PEER }])).rejects.toBeInstanceOf(EffectDeniedError);
          expect(send).toHaveBeenCalledOnce();
          expect(spies.sendMessage).not.toHaveBeenCalled();
        });

        it('treats a thread send reply without a message id as an error with a code', async () => {
          const send = await threadSpy();
          send.mockResolvedValue({});
          await squareSpies();
          const { instance } = engine(() => profileReply());
          await expect(instance.send(thread, 'x', null, lease)).rejects.toMatchObject({ code: 'THREAD_SEND_NO_MESSAGE_ID' });
        });

        it('unsends and reacts with the thread MID, checks the own member of the community chat, and refuses UNDO', async () => {
          const spies = await squareSpies();
          const { instance } = engine(() => profileReply());
          await instance.unsend(thread, '7001', lease, MEMBER);
          expect(spies.unsendMessage.mock.calls[0]![0]).toEqual({ messageId: '7001', squareChatMid: SQUARE_CHAT, threadMid: THREAD });
          expect(spies.getSquareChat.mock.calls[0]![0]).toEqual({ squareChatMid: SQUARE_CHAT });
          await expect(instance.unsend(thread, '7002', lease, `p${'9'.repeat(32)}`)).rejects.toBeInstanceOf(EffectDeniedError);
          await expect(instance.unsend(thread, '7002', lease)).rejects.toBeInstanceOf(EffectDeniedError);
          expect(spies.unsendMessage).toHaveBeenCalledOnce();
          await instance.react(thread, '7001', 'NICE', lease);
          expect(spies.reactToMessage.mock.calls[0]![0]).toEqual({ request: { reqSeq: 0, squareChatMid: SQUARE_CHAT, threadMid: THREAD,
            messageId: '7001', reactionType: 2 } });
          await expect(instance.react(thread, '7001', 'UNDO', lease)).rejects.toBeInstanceOf(EffectDeniedError);
          expect(spies.reactToMessage).toHaveBeenCalledOnce();
        });

        it('refuses thread media and thread history, and refuses a thread without a community chat', async () => {
          const spies = await squareSpies();
          const { instance } = engine(() => profileReply());
          await expect(instance.sendMedia(thread, { kind: 'image', bytes: Buffer.from('a'), fileName: 'a.png' }, lease)).rejects.toBeInstanceOf(EffectDeniedError);
          await expect(instance.history(thread, null, 10)).rejects.toBeInstanceOf(EffectDeniedError);
          await expect(instance.send({ chatType: 'thread', chatId: THREAD, parentChatId: GROUP }, 'x', null, lease)).rejects.toBeInstanceOf(EffectDeniedError);
          await expect(instance.send({ chatType: 'thread', chatId: THREAD }, 'x', null, lease)).rejects.toBeInstanceOf(EffectDeniedError);
          expect(spies.uploadObjTalk).not.toHaveBeenCalled();
        });

        it('denies a thread write in a read-only mode', async () => {
          const send = await threadSpy();
          const spies = await squareSpies();
          const monitor = engine(() => profileReply(), { mode: 'MONITOR_ONLY' }).instance;
          await expect(monitor.send(thread, 'x', null, lease)).rejects.toBeInstanceOf(EffectDeniedError);
          await expect(monitor.react(thread, '7001', 'NICE', lease)).rejects.toBeInstanceOf(EffectDeniedError);
          expect(send).not.toHaveBeenCalled();
          expect(spies.reactToMessage).not.toHaveBeenCalled();
        });
      });

      it('uploads an image through SquareChat.sendImage, refuses a file, and refuses a mismatched chat id', async () => {
        const spies = await squareSpies();
        const { instance } = engine(() => profileReply());
        const result = await instance.sendMedia(community, { kind: 'image', bytes: Buffer.from('png'), fileName: 'a.png' }, lease);
        expect(result).toEqual({ messageId: null });
        expect(spies.uploadObjTalk.mock.calls[0]![0]).toBe(SQUARE_CHAT);
        expect(spies.uploadObjTalk.mock.calls[0]![1]).toBe('image');
        expect(spies.uploadObjTalk.mock.calls[0]![3]).toBeUndefined();
        await expect(instance.sendMedia(community, { kind: 'file', bytes: Buffer.from('a'), fileName: 'a.txt' }, lease)).rejects.toBeInstanceOf(EffectDeniedError);
        await expect(instance.sendMedia({ chatType: 'community', chatId: GROUP }, { kind: 'image', bytes: Buffer.from('a'), fileName: 'a.png' }, lease))
          .rejects.toBeInstanceOf(EffectDeniedError);
        expect(spies.uploadObjTalk).toHaveBeenCalledOnce();
      });

      it('denies a community write in a read-only mode and refuses community history', async () => {
        const spies = await squareSpies();
        const monitor = engine(() => profileReply(), { mode: 'MONITOR_ONLY' }).instance;
        await expect(monitor.send(community, 'x', null, lease)).rejects.toBeInstanceOf(EffectDeniedError);
        await expect(monitor.react(community, '7001', 'NICE', lease)).rejects.toBeInstanceOf(EffectDeniedError);
        await expect(monitor.history(community, null, 10)).rejects.toBeInstanceOf(EffectDeniedError);
        expect(spies.sendMessage).not.toHaveBeenCalled();
        expect(spies.reactToMessage).not.toHaveBeenCalled();
      });

      it('reads the title, the community id and the own member id from one getSquareChat call', async () => {
        const spies = await squareSpies();
        const { instance } = engine(() => profileReply());
        expect(await instance.getSquareChatTitle(SQUARE_CHAT)).toEqual({ title: 'Synthetic Community', squareMid: `s${'f'.repeat(32)}`, ownMemberMid: MEMBER });
        expect(spies.getSquareChat).toHaveBeenCalledOnce();
        expect(spies.getSquareChat.mock.calls[0]![0]).toEqual({ squareChatMid: SQUARE_CHAT });
      });
    });

    it('denies a write without a valid lease or in a read-only mode before any linejs call', async () => {
      const { sendMessage, getChats } = await talkSpies();
      const { instance, calls } = engine(() => profileReply());
      const wrong = { ...lease, controlEpoch: 8 };
      await expect(instance.send({ chatType: 'group', chatId: GROUP }, 'x', null, wrong)).rejects.toBeInstanceOf(EffectDeniedError);
      await expect(instance.react({ chatType: 'group', chatId: GROUP }, '1', 'NICE', wrong)).rejects.toBeInstanceOf(EffectDeniedError);
      await expect(instance.unsend?.({ chatType: 'group', chatId: GROUP }, '1', wrong)).rejects.toBeInstanceOf(EffectDeniedError);
      const monitor = engine(() => profileReply(), { mode: 'MONITOR_ONLY' });
      await expect(monitor.instance.send({ chatType: 'direct', chatId: PEER }, 'x', null, lease)).rejects.toBeInstanceOf(EffectDeniedError);
      expect(sendMessage).not.toHaveBeenCalled();
      expect(getChats).not.toHaveBeenCalled();
      expect(calls).toHaveLength(0);
      expect(monitor.calls).toHaveLength(0);
    });

    it('follows the original MONITOR_ONLY rule: manual send, manual media and unsend pass; other writes and PAUSED do not', async () => {
      const { sendMessage } = await talkSpies();
      const { TalkService } = await import(new URL('../../../node_modules/@evex/linejs/base/service/talk/mod.js', import.meta.url).href) as {
        TalkService: { prototype: Record<string, (...args: any[]) => Promise<unknown>> };
      };
      const unsendMessage = vi.spyOn(TalkService.prototype, 'unsendMessage').mockResolvedValue(undefined);
      const react = vi.spyOn(TalkService.prototype, 'react').mockResolvedValue(undefined);
      const monitor = engine(() => profileReply(), { mode: 'MONITOR_ONLY' }).instance;
      const group = { chatType: 'group' as const, chatId: GROUP };
      expect(await monitor.send(group, 'x', null, lease, true)).toEqual({ messageId: '9001' });
      await expect(monitor.send(group, 'x', null, lease, false)).rejects.toBeInstanceOf(EffectDeniedError);
      await expect(monitor.sendMedia(group, { kind: 'file', bytes: Buffer.from('a'), fileName: 'a.txt' }, lease, false))
        .rejects.toBeInstanceOf(EffectDeniedError);
      await monitor.unsend(group, '1', lease);
      expect(unsendMessage).toHaveBeenCalledOnce();
      await expect(monitor.react(group, '1', 'NICE', lease)).rejects.toBeInstanceOf(EffectDeniedError);
      await expect(monitor.send(group, 'x', null, { ...lease, controlEpoch: 8 }, true)).rejects.toBeInstanceOf(EffectDeniedError);
      const paused = engine(() => profileReply(), { mode: 'PAUSED' }).instance;
      await expect(paused.send(group, 'x', null, lease, true)).rejects.toBeInstanceOf(EffectDeniedError);
      await expect(paused.unsend(group, '1', lease)).rejects.toBeInstanceOf(EffectDeniedError);
      expect(sendMessage).toHaveBeenCalledOnce();
      expect(react).not.toHaveBeenCalled();
    });

    it('denies friend add with SIDE_EFFECT_DENIED and makes no request', async () => {
      const { instance, calls } = engine(() => success('addFriendByMid'));
      await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
      const started = vi.fn();
      expect(await instance.addFriendByMid(PEER, lease, started, undefined, GROUP))
        .toEqual({ status: 'failed', error: 'SIDE_EFFECT_DENIED' });
      expect(await instance.addFriendByMid(PEER, lease, started))
        .toEqual({ status: 'failed', error: 'SIDE_EFFECT_DENIED' });
      expect(started).not.toHaveBeenCalled();
      expect(calls).toHaveLength(0);
    });

    it('addFriendByBasis is denied unless enabled, and makes no request', async () => {
      const { instance, calls } = engine(() => success('addFriendByMid'));
      await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
      expect(await instance.addFriendByBasis(PEER, { kind: 'sharedChat', chatMid: GROUP }, lease, {}))
        .toEqual({ status: 'failed', error: 'SIDE_EFFECT_DENIED' });
      expect(calls).toHaveLength(0);
    });

    it('addFriendByBasis is denied outside ACTIVE_CONTROL', async () => {
      const { instance, calls } = engine(() => success('addFriendByMid'), { mode: 'MONITOR_ONLY' });
      await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
      expect(await instance.addFriendByBasis(PEER, { kind: 'reciprocal' }, lease, { enabled: true }))
        .toEqual({ status: 'failed', error: 'SIDE_EFFECT_DENIED' });
      expect(calls).toHaveLength(0);
    });

    it('addFriendByBasis fails closed with BASIS_NOT_VERIFIED and sends nothing', async () => {
      const { instance, calls } = engine(() => success('addFriendByMid'));
      await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
      for (const basis of [{ kind: 'sharedChat', chatMid: GROUP }] as const) {
        expect(await instance.addFriendByBasis(PEER, basis, lease, { enabled: true }))
          .toEqual({ status: 'failed', error: 'BASIS_NOT_VERIFIED' });
      }
      expect(calls).toHaveLength(0);
    });

    describe('sharedChat basis', () => {
      async function withGroup(mockMembers: string[]) {
        const { Client } = await import('@evex/linejs');
        vi.spyOn(Client.prototype, 'fetchJoinedChats').mockResolvedValue([
          { mid: GROUP, raw: { chatName: 'G', extra: { groupExtra: { memberMids: mockMembers } } } }] as never);
        vi.spyOn(Client.prototype, 'fetchUsers').mockResolvedValue([] as never);
        const made = engine((call) => call.method === 'getProfile' ? profileReply() : success('addFriendByMid'));
        await made.instance.loginToken(TOKEN);
        await made.instance.listConversations();
        made.calls.length = 0;
        return made;
      }

      it('sends the talkroom:message reference and the chat tracking meta', async () => {
        const { instance, calls } = await withGroup([PEER]);
        expect(await instance.addFriendByBasis(PEER, { kind: 'sharedChat', chatMid: GROUP }, lease, { enabled: true }))
          .toEqual({ status: 'added', error: null });
        const sent = calls.filter((call) => call.method === 'addFriendByMid');
        expect(sent).toHaveLength(1);
        const text = JSON.stringify(sent[0]!.data, (_key, value) => typeof value === 'bigint' ? value.toString() : value);
        expect(text).toContain('{\\"screen\\":\\"talkroom:message\\",\\"spec\\":\\"native\\"}');
        expect(text).not.toContain('groupMemberList');
        expect(text).toContain(GROUP);
        instance.revoke();
      });
    });

    describe('generateOwnTicket', () => {
      async function generateSpy() {
        const { TalkService } = await import(new URL('../../../node_modules/@evex/linejs/base/service/talk/mod.js', import.meta.url).href) as {
          TalkService: { prototype: Record<string, (...args: any[]) => Promise<unknown>> };
        };
        return vi.spyOn(TalkService.prototype, 'generateUserTicket');
      }

      it('calls generateUserTicket with the official values and returns the id', async () => {
        const spy = await generateSpy();
        spy.mockResolvedValue({ id: 'tk-1_A' });
        const { instance } = engine(() => success('generateUserTicket'));
        await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
        expect(await instance.generateOwnTicket(lease)).toEqual({ status: 'ok', ticketId: 'tk-1_A' });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith({ expirationTime: 9223372036854775807n, maxUseCount: 2147483647 });
      });

      it('returns TICKET_INVALID for an id that is missing, empty or not a string, and passes any other string', async () => {
        const spy = await generateSpy();
        const { instance } = engine(() => success('generateUserTicket'));
        await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
        for (const result of [{}, null, { id: '' }, { id: 5 }]) {
          spy.mockResolvedValueOnce(result);
          expect(await instance.generateOwnTicket(lease)).toEqual({ status: 'failed', error: 'TICKET_INVALID' });
        }
        const odd = `a b/${'c'.repeat(200)}`;
        spy.mockResolvedValueOnce({ id: odd });
        expect(await instance.generateOwnTicket(lease)).toEqual({ status: 'ok', ticketId: odd });
      });

      it('is denied without write permission and makes no call', async () => {
        const spy = await generateSpy();
        spy.mockResolvedValue({ id: 'tk-1_A' });
        const { instance, calls } = engine(() => success('generateUserTicket'), { mode: 'MONITOR_ONLY' });
        await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
        expect(await instance.generateOwnTicket(lease)).toEqual({ status: 'failed', error: 'SIDE_EFFECT_DENIED' });
        expect(spy).not.toHaveBeenCalled();
        expect(calls).toHaveLength(0);
      });
    });

    describe('reciprocal basis', () => {
      async function incomingSpy() {
        const { TalkService } = await import(new URL('../../../node_modules/@evex/linejs/base/service/talk/mod.js', import.meta.url).href) as {
          TalkService: { prototype: Record<string, (...args: any[]) => Promise<unknown>> };
        };
        return vi.spyOn(TalkService.prototype, 'getRecentFriendRequests');
      }

      it('sends and returns added when the target is in the incoming list', async () => {
        (await incomingSpy()).mockResolvedValue({ recentIncomings: [{ mid: PEER }] });
        const { instance, calls } = engine(() => success('addFriendByMid'));
        await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
        expect(await instance.addFriendByBasis(PEER, { kind: 'reciprocal' }, lease, { enabled: true }))
          .toEqual({ status: 'added', error: null });
        expect(calls.filter((call) => call.method === 'addFriendByMid')).toHaveLength(1);
      });

      it.each([
        ['be rejectionReason 3', [[12, 1, [[8, 1, 3], [11, 2, 'hint']]]], { status: 'failed', error: 'LINE_RELATION_ADD_TOO_MANY_FRIENDS' }],
        ['be rejectionReason 7', [[12, 1, [[8, 1, 7], [11, 2, 'hint']]]], { status: 'failed', error: 'LINE_RELATION_ADD_TRACKING_META_UPGRADE_FAVORED' }],
        ['te code NOT_FOUND', [[12, 3, [[8, 1, 5], [11, 2, 'reason']]]], { status: 'failed', error: 'LINE_TALK_NOT_FOUND' }],
        ['ce', [[12, 2, [[11, 1, 'hint']]]], { status: 'unknown', error: 'TRANSPORT_OUTCOME_UNKNOWN' }],
      ])('keeps the real LINE code of a %s reply of addFriendByMid', async (_name, fields, expected) => {
        (await incomingSpy()).mockResolvedValue({ recentIncomings: [{ mid: PEER }] });
        const { instance } = engine(() => reply('addFriendByMid', fields as unknown[]));
        await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
        expect(await instance.addFriendByBasis(PEER, { kind: 'reciprocal' }, lease, { enabled: true })).toEqual(expected);
      });

      it('returns BASIS_NOT_VERIFIED and sends nothing when the target is not in the incoming list', async () => {
        (await incomingSpy()).mockResolvedValue({ recentIncomings: [{ mid: `u${'d'.repeat(32)}` }] });
        const { instance, calls } = engine(() => success('addFriendByMid'));
        await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
        expect(await instance.addFriendByBasis(PEER, { kind: 'reciprocal' }, lease, { enabled: true }))
          .toEqual({ status: 'failed', error: 'BASIS_NOT_VERIFIED' });
        expect(calls).toHaveLength(0);
      });

      it('returns BASIS_NOT_VERIFIED and sends nothing when the incoming read throws', async () => {
        (await incomingSpy()).mockRejectedValue(new Error('read failed'));
        const { instance, calls } = engine(() => success('addFriendByMid'));
        await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
        expect(await instance.addFriendByBasis(PEER, { kind: 'reciprocal' }, lease, { enabled: true }))
          .toEqual({ status: 'failed', error: 'BASIS_NOT_VERIFIED' });
        expect(calls).toHaveLength(0);
      });
    });

    describe('qrTicket basis', () => {
      async function ticketSpy() {
        const { TalkService } = await import(new URL('../../../node_modules/@evex/linejs/base/service/talk/mod.js', import.meta.url).href) as {
          TalkService: { prototype: Record<string, (...args: any[]) => Promise<unknown>> };
        };
        return vi.spyOn(TalkService.prototype, 'findContactByUserTicket');
      }

      it('sends with userTicket when the ticket owner is the target', async () => {
        const spy = await ticketSpy();
        spy.mockResolvedValue({ mid: PEER });
        const { instance, calls } = engine(() => success('addFriendByMid'));
        await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
        expect(await instance.addFriendByBasis(PEER, { kind: 'qrTicket', ticket: 'tk-1_A' }, lease, { enabled: true }))
          .toEqual({ status: 'added', error: null });
        expect(spy).toHaveBeenCalledWith({ ticketIdWithTag: 'tk-1_A' });
        expect(calls.filter((call) => call.method === 'addFriendByMid')).toHaveLength(1);
        expect(JSON.stringify(calls.find((call) => call.method === 'addFriendByMid'))).toContain('tk-1_A');
      });

      it('returns BASIS_NOT_VERIFIED and sends nothing when the ticket owner is another MID', async () => {
        (await ticketSpy()).mockResolvedValue({ mid: `u${'d'.repeat(32)}` });
        const { instance, calls } = engine(() => success('addFriendByMid'));
        await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
        expect(await instance.addFriendByBasis(PEER, { kind: 'qrTicket', ticket: 'tk' }, lease, { enabled: true }))
          .toEqual({ status: 'failed', error: 'BASIS_NOT_VERIFIED' });
        expect(calls).toHaveLength(0);
      });

      it('returns BASIS_NOT_VERIFIED and sends nothing when the ticket read throws', async () => {
        (await ticketSpy()).mockRejectedValue(new Error('read failed'));
        const { instance, calls } = engine(() => success('addFriendByMid'));
        await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
        expect(await instance.addFriendByBasis(PEER, { kind: 'qrTicket', ticket: 'tk' }, lease, { enabled: true }))
          .toEqual({ status: 'failed', error: 'BASIS_NOT_VERIFIED' });
        expect(calls).toHaveLength(0);
      });

      it('returns BASIS_NOT_VERIFIED with no read and no send when the ticket format is bad', async () => {
        const spy = await ticketSpy();
        spy.mockResolvedValue({ mid: PEER });
        const { instance, calls } = engine(() => success('addFriendByMid'));
        await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
        expect(await instance.addFriendByBasis(PEER, { kind: 'qrTicket', ticket: 'a b' }, lease, { enabled: true }))
          .toEqual({ status: 'failed', error: 'BASIS_NOT_VERIFIED' });
        expect(spy).not.toHaveBeenCalled();
        expect(calls).toHaveLength(0);
      });
    });
  });

  describe('readContactRelation', () => {
    const entry = (fields: unknown[]) => [[11, 1, PEER], [8, 2, 1], ...fields];
    // UserFriendDetail field 6 `hidden` (bool) keeps the union member non-empty; linejs drops an empty struct.
    const friendEntry = entry([[12, 4, [[12, 1, [[2, 6, false]]]]]]);
    const contactsReply = (entries: unknown[][]) => success('getContactsV3', [[15, 1, [12, entries]]]);

    it('sends the linejs getContactsV3 request on /RE4 and maps the entry of the target', async () => {
      const { instance, calls } = engine(() => contactsReply([[[11, 1, `u${'d'.repeat(32)}`]], friendEntry]));
      await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
      expect(await instance.readContactRelation(PEER, lease)).toEqual({ ok: true, relation: 'FRIEND' });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ method: 'getContactsV3', path: '/RE4', token: TOKEN });
      // linejs relation.getContactsV3({ mids }): request 1; targetUsers 1 (targetUserMid 1), syncReason 2 (AUTO_REPAIR is 5), no strict flag.
      expect(calls[0]!.data).toEqual({ 1: { 1: [{ 1: PEER }], 2: 5 } });
    });

    // linejs builds the message as `Request internal failed, <method>(<path>) -> <JSON of the reply>`, so a server text in the reply
    // reaches `isApiNotCapable`. The reply here is a real thrift exception reply that carries that text.
    const notCapable = (method: string) => reply(method, [[12, 3, [[8, 1, 5], [11, 2, `API method not capable: '${method}'`]]]]);
    const v2Reply = (status: number | null) => success('getContactsV2', [[13, 1, [11, 12, {
      [PEER]: status === null ? [[8, 2, 1]] : [[12, 3, [[11, 1, PEER], [8, 11, status]]]],
    }]]]);

    it('falls back to getContactsV2 when getContactsV3 is not capable, and maps ContactStatus FRIEND', async () => {
      const { instance, calls } = engine((call) => call.method === 'getContactsV3' ? notCapable('getContactsV3') : v2Reply(1));
      await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
      expect(await instance.readContactRelation(PEER, lease)).toEqual({ ok: true, relation: 'FRIEND' });
      expect(calls.map((call) => call.method)).toEqual(['getContactsV3', 'getContactsV2']);
      // linejs talk.getContactsV2({ mids }): request 1; mids 1.
      expect(calls[1]!.data).toEqual({ 1: { 1: [PEER] } });
    });

    it('maps ContactStatus RECOMMEND of a getContactsV2 entry to RECOMMENDED', async () => {
      const { instance } = engine((call) => call.method === 'getContactsV3' ? notCapable('getContactsV3') : v2Reply(3));
      await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
      expect(await instance.readContactRelation(PEER, lease)).toEqual({ ok: true, relation: 'RECOMMENDED' });
    });

    it('fails with RELATION_STATUS_UNAVAILABLE when the getContactsV2 entry has no contact status', async () => {
      const { instance } = engine((call) => call.method === 'getContactsV3' ? notCapable('getContactsV3') : v2Reply(null));
      await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
      expect(await instance.readContactRelation(PEER, lease)).toEqual({ ok: false, error: 'RELATION_STATUS_UNAVAILABLE' });
    });

    it('keeps the real LINE code when getContactsV2 also fails', async () => {
      const { instance, calls } = engine((call) => call.method === 'getContactsV3' ? notCapable('getContactsV3')
        : reply('getContactsV2', [[12, 1, [[8, 1, 3], [11, 2, 'hint']]]]));
      await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
      expect((await instance.readContactRelation(PEER, lease)).ok).toBe(false);
      expect(calls.map((call) => call.method)).toEqual(['getContactsV3', 'getContactsV2']);
    });

    it('does not call getContactsV2 for a V3 reply that is not "API method not capable"', async () => {
      const { instance, calls } = engine(() => reply('getContactsV3', [[12, 1, [[8, 1, 9], [11, 2, 'hint']]]]));
      await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
      expect(await instance.readContactRelation(PEER, lease)).toEqual({ ok: false, error: 'LINE_RELATION_ADD_FEATURE_RESTRICTED' });
      expect(calls.map((call) => call.method)).toEqual(['getContactsV3']);
    });

    it('maps a friend entry', async () => {
      const { instance } = engine(() => contactsReply([friendEntry]));
      await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
      expect(await instance.readContactRelation(PEER, lease)).toEqual({ ok: true, relation: 'FRIEND' });
    });

    it('fails with RELATION_STATUS_UNAVAILABLE when no entry has the target MID', async () => {
      const { instance } = engine(() => contactsReply([]));
      await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
      expect(await instance.readContactRelation(PEER, lease)).toEqual({ ok: false, error: 'RELATION_STATUS_UNAVAILABLE' });
    });

    it.each([
      ['be rejectionReason 3', [[12, 1, [[8, 1, 3], [11, 2, 'hint']]]], 'LINE_RELATION_ADD_TOO_MANY_FRIENDS'],
      ['te code NOT_FOUND', [[12, 3, [[8, 1, 5], [11, 2, 'reason']]]], 'LINE_TALK_NOT_FOUND'],
      ['ce', [[12, 2, [[11, 1, 'hint']]]], 'RELATION_OUTCOME_UNKNOWN'],
    ])('keeps the real LINE code of a %s reply of getContactsV3', async (_name, fields, error) => {
      const { instance } = engine(() => reply('getContactsV3', fields as unknown[]));
      await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
      expect(await instance.readContactRelation(PEER, lease)).toEqual({ ok: false, error });
    });
  });

  it('emits authInvalidated and keeps the real LINE error code when linejs reports NOT_AUTHORIZED_DEVICE', async () => {
    const { instance } = engine(() => exception('getProfile', 8));
    await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
    const invalidated = vi.fn();
    instance.on('authInvalidated', invalidated);
    await expect(instance.refreshOwnProfile()).rejects.toBeDefined();
    await expect(instance.refreshOwnProfile()).rejects.toBeDefined();
    expect(invalidated).toHaveBeenCalledOnce();
    expect(invalidated.mock.calls[0]![0]).toMatchObject({ upstreamCode: 8 });
    instance.revoke();
  });

  it('marks a friend member true and a blocked friend member false in the catalog', async () => {
    const { Client } = await import('@evex/linejs');
    vi.spyOn(Client.prototype, 'fetchJoinedChats').mockResolvedValue([]);
    const user = (mid: string, extra: Record<string, unknown>) => ({ mid, raw: { targetProfileDetail: { profileName: mid }, ...extra } });
    vi.spyOn(Client.prototype, 'fetchUsers').mockResolvedValue([
      user(PEER, { friendDetail: { user: {} } }), user(`u${'d'.repeat(32)}`, { blockDetail: { user: {} } })] as never);
    const { instance } = engine(() => profileReply());
    const items = await instance.listConversations();
    expect(items.map((item) => [item.chatId, item.members[0]!.friend])).toEqual([[PEER, true], [`u${'d'.repeat(32)}`, false]]);
    instance.revoke();
  });

  it('reads name, nickname, picture and blocked state from the V2 contact shape in the catalog', async () => {
    const { Client } = await import('@evex/linejs');
    vi.spyOn(Client.prototype, 'fetchJoinedChats').mockResolvedValue([]);
    const blocked = `u${'d'.repeat(32)}`;
    vi.spyOn(Client.prototype, 'fetchUsers').mockResolvedValue([
      { mid: PEER, raw: { targetUserMid: PEER, contact: { displayName: 'Ann', displayNameOverridden: 'Annie', picturePath: '/p/abc', status: 1 } } },
      { mid: blocked, raw: { targetUserMid: blocked, contact: { displayName: 'Bob', status: 'FRIEND_BLOCKED' } } }] as never);
    const { instance } = engine(() => profileReply());
    const items = await instance.listConversations();
    expect(items.map((item) => [item.title, item.members[0]!.displayName, item.members[0]!.nickname, item.members[0]!.friend]))
      .toEqual([['Annie', 'Ann', 'Annie', true], ['Bob', 'Bob', undefined, false]]);
    expect(items[0]!.picturePath).toEqual(expect.any(String));
    instance.revoke();
  });

  it('maps GroupExtra field 6 (addFriendDisabled) to canAddMemberAsFriend and gives true when the field is absent', async () => {
    const chat =(mid: string, groupExtra: unknown[]) => [[8, 1, 0], [11, 2, mid], [11, 6, 'G'], [12, 8, [[12, 1, groupExtra]]]];
    const disabled = `c${'1'.repeat(32)}`;
    const enabled = `c${'2'.repeat(32)}`;
    const unknown = `c${'3'.repeat(32)}`;
    const { Client } = await import('@evex/linejs');
    vi.spyOn(Client.prototype, 'fetchUsers').mockResolvedValue([]);
    const { instance } = engine((call) => {
      if (call.method === 'getAllChatMids') return success('getAllChatMids', [[14, 1, [11, [disabled, enabled, unknown]]]]);
      if (call.method === 'getChats') return success('getChats', [[15, 1, [12, [
        chat(disabled, [[11, 1, OWN], [2, 6, true]]), chat(enabled, [[11, 1, OWN], [2, 6, false]]), chat(unknown, [[11, 1, OWN]])]]]]);
      return success(call.method);
    });
    const items = await instance.listConversations();
    const byId = new Map(items.map((item) => [item.chatId, item]));
    expect(byId.get(disabled)!.canAddMemberAsFriend).toBe(false);
    expect(byId.get(enabled)!.canAddMemberAsFriend).toBe(true);
    // APK iu8/wb.java:468: field 6 defaults to false, so an absent field with groupExtra present means true.
    expect(byId.get(unknown)!.canAddMemberAsFriend).toBe(true);
    instance.revoke();
  });

  it('reports RELATION_DETAIL_RPC_FAILED when the friend detail read fails', async () => {
    const { Client } = await import('@evex/linejs');
    vi.spyOn(Client.prototype, 'getUser').mockRejectedValue(new Error('read failed'));
    const { instance } = engine(() => profileReply());
    expect(await instance.checkFriendRelationDiagnostic(PEER, lease)).toMatchObject({ status: 'unknown', error: 'RELATION_DETAIL_RPC_FAILED' });
    instance.revoke();
  });

  it('returns the linejs fileName of an E2EE file and keeps no name for a plain download', async () => {
    const { LinejsFullClient } = await import('./linejs-client-full.js');
    const e2ee = vi.spyOn(LinejsFullClient.prototype, 'downloadE2eeMessageFile')
      .mockResolvedValue(new File([new Uint8Array([1, 2, 3])], 'report.pdf'));
    const plain = vi.spyOn(LinejsFullClient.prototype, 'downloadMessageData').mockResolvedValue(new Blob([new Uint8Array([4])]));
    const { instance } = engine(() => profileReply());
    await instance.loginToken(TOKEN);
    const identity = { accountId: 'account-A', chatType: 'direct' as const, chatId: PEER, ownMid: OWN, messageId: '100', kind: 'file' as const,
      externalAttachmentId: 'oid1' };
    const message = { id: '100', from: PEER, to: OWN, toType: 0, contentType: 14, chunks: ['AAAA'], contentMetadata: { OID: 'oid1', SID: 'emf' } };
    const result = await instance.download('file', '100', 'oid1', message as never, { signal: new AbortController().signal, maxBytes: 1024, identity });
    expect(result.name).toBe('report.pdf');
    const received: number[] = [];
    for await (const chunk of result.source) received.push(...chunk);
    expect(received).toEqual([1, 2, 3]);
    expect(e2ee).toHaveBeenCalledOnce();
    expect(plain).not.toHaveBeenCalled();
    instance.revoke();
  });

  it('downloads a community file through the OBS square call only, with no Talk getData and no E2EE call', async () => {
    const { LinejsFullClient } = await import('./linejs-client-full.js');
    const square = vi.spyOn(LinejsFullClient.prototype, 'squareDownloadMessageData')
      .mockResolvedValue(new File([new Uint8Array([7, 8])], 'ignored.bin'));
    const e2ee = vi.spyOn(LinejsFullClient.prototype, 'downloadE2eeMessageFile').mockResolvedValue(null);
    const plain = vi.spyOn(LinejsFullClient.prototype, 'downloadMessageData').mockResolvedValue(new Blob([]));
    const { instance } = engine(() => profileReply());
    await instance.loginToken(TOKEN);
    const chatId = `m${'c'.repeat(32)}`;
    const identity = { accountId: 'account-A', chatType: 'community' as const, chatId, ownMid: OWN, messageId: '200', kind: 'file' as const,
      externalAttachmentId: '200' };
    const message = { id: '200', from: `p${'d'.repeat(32)}`, to: chatId, toType: 4, contentType: 14, contentMetadata: { FILE_SIZE: '2' } };
    const result = await instance.download('file', '200', '200', message as never, { signal: new AbortController().signal, maxBytes: 1024, identity });
    expect(result.name).toBeNull();
    const received: number[] = [];
    for await (const chunk of result.source) received.push(...chunk);
    expect(received).toEqual([7, 8]);
    expect(square).toHaveBeenCalledOnce();
    expect(square.mock.calls[0]![0]).toBe('200');
    expect(e2ee).not.toHaveBeenCalled();
    expect(plain).not.toHaveBeenCalled();
    instance.revoke();
  });

  it('passes only messageId and isSquare:true to linejs obs.downloadMessageData for a community file', async () => {
    const { LineObs } = await import(new URL('../../../node_modules/@evex/linejs/base/obs/mod.js', import.meta.url).href) as {
      LineObs: { prototype: { downloadMessageData: (options: unknown) => Promise<File> } };
    };
    const obs = vi.spyOn(LineObs.prototype, 'downloadMessageData').mockResolvedValue(new File([new Uint8Array([9])], 'x.bin'));
    const { instance, calls } = engine(() => profileReply());
    await instance.loginToken(TOKEN);
    const callsBefore = calls.length;
    const chatId = `m${'c'.repeat(32)}`;
    const identity = { accountId: 'account-A', chatType: 'community' as const, chatId, ownMid: OWN, messageId: '201', kind: 'file' as const,
      externalAttachmentId: '201' };
    const message = { id: '201', from: `p${'d'.repeat(32)}`, to: chatId, toType: 4, contentType: 14, contentMetadata: { FILE_SIZE: '1' } };
    await instance.download('file', '201', '201', message as never, { signal: new AbortController().signal, maxBytes: 1024, identity });
    expect(obs).toHaveBeenCalledOnce();
    expect(obs.mock.calls[0]![0]).toStrictEqual({ messageId: '201', isSquare: true });
    expect(calls.length).toBe(callsBefore);
    instance.revoke();
  });

  it('keeps a decoded Talk rejection as a LINE_TALK error and does not invalidate the session', async () => {
    const { instance } = engine(() => exception('getProfile', 4));
    await instance.installSecrets({ token: TOKEN, qrCert: null, e2eeStorage: null });
    const invalidated = vi.fn();
    instance.on('authInvalidated', invalidated);
    await expect(instance.refreshOwnProfile()).rejects.toMatchObject({ code: 'LINE_TALK_EXCESSIVE_ACCESS', upstreamCode: 4 });
    expect(invalidated).not.toHaveBeenCalled();
  });

  it('lists the albums of a direct chat by the one-to-one chat id (homeChatId), not the peer MID', async () => {
    const { readLinejsChatResource } = await import('./linejs-client-engine-resources.js');
    const home = `o${'c'.repeat(32)}`;
    const listAlbums = vi.fn(async () => ({ result: { albums: [
      { albumId: '1', chatId: home, title: 'mine', photoCount: 2 }, { albumId: '2', chatId: PEER, title: 'other', photoCount: 1 }] } }));
    const full = { authToken: TOKEN, profile: { mid: OWN }, listAlbums } as never;
    const command = { type: 'readChatResource', action: 'listAlbums', chatType: 'direct', chatId: PEER, homeChatId: home } as never;
    const value = await readLinejsChatResource(full, command, new AbortController().signal);
    // The result keeps the requested chat id (the peer MID), so Main matches the album to the conversation.
    expect(value.albums).toEqual([expect.objectContaining({ albumId: '1', chatId: PEER })]);
  });
});
