import { mkdtemp, mkdir, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AttachmentStorageService, FIXED_DOWNLOAD_FOLDER_REPLY } from './attachment-storage-service.js';

const folder = (folderId: string, kind: 'classified' | 'default', relativeRoot: string) =>
  ({ folderId, kind, root: '', description: '', placement: 'chat_attachments' as const, relativeRoot });
const defaultFolder = folder('default-1', 'default', '');
const noBackfill = { listBackfillChatPage: vi.fn().mockResolvedValue({ chats: [], next: null }), listRecoveryChats: vi.fn().mockResolvedValue([]) };

describe('AttachmentStorageService folder rules', () => {
  let directory: string | undefined;
  afterEach(async () => { if (directory) await rm(directory, { recursive: true, force: true }); directory = undefined; });

  it('answers every /folder temp form with the fixed reply and changes nothing', async () => {
    const repository = { addFolder: vi.fn(), removeFolder: vi.fn(), retryFailed: vi.fn(), claimJobs: vi.fn().mockResolvedValue([]) };
    const service = new AttachmentStorageService({ repository: repository as never, messages: { getAttachment: vi.fn() } as never, attachmentRoot: path.join(tmpdir(), 'primary') });
    const key = { accountId: 'account', chatType: 'group' as const, chatId: 'chat' };
    for (const command of [{ action: 'temp_show' }, { action: 'temp_off' }, { action: 'temp_retry' }, { action: 'temp_set', path: 'D:\\x' }] as const) {
      expect(await service.executeFolderCommand(key, 'admin', { type: 'folder', ...command } as never)).toBe(FIXED_DOWNLOAD_FOLDER_REPLY);
    }
    expect(FIXED_DOWNLOAD_FOLDER_REPLY).toBe('下載資料夾已固定為本聊天室資料夾的「附件」');
    expect(repository.addFolder).not.toHaveBeenCalled();
    expect(repository.removeFolder).not.toHaveBeenCalled();
    expect(repository.retryFailed).not.toHaveBeenCalled();
    await service.shutdown();
  });

  it('adds a folder by name inside 附件 and refuses absolute paths, invalid names and a fixed default folder', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'line-attachments-name-'));
    const attachments = path.join(directory, 'attachments');
    await mkdir(attachments);
    const added = folder('folder-1', 'classified', 'invoices/2026');
    const repository = {
      ensureChatAttachmentsFolder: vi.fn().mockResolvedValue(defaultFolder),
      listFolders: vi.fn().mockResolvedValue([defaultFolder]),
      addFolder: vi.fn().mockResolvedValue({ folder: added, folders: [defaultFolder, added] }),
      setDefaultRoot: vi.fn(), admitReadyPage: vi.fn(), claimJobs: vi.fn().mockResolvedValue([]),
    };
    const onError = vi.fn();
    const service = new AttachmentStorageService({ repository: repository as never, messages: { getAttachment: vi.fn() } as never,
      attachmentRoot: path.join(directory, 'primary'), chatAttachmentsRoot: async () => attachments, onError });
    const key = { accountId: 'account', chatType: 'group' as const, chatId: 'chat' };
    const result = await service.addFolder(key, 'invoices/2026', ' bills ');
    expect(result).toMatchObject({ ok: true, count: 1, folderId: 'folder-1', backfill: false });
    expect(repository.addFolder).toHaveBeenCalledWith(key, 'invoices/2026', 'bills');
    expect((await stat(path.join(attachments, 'invoices', '2026'))).isDirectory()).toBe(true);
    repository.addFolder.mockClear();
    for (const absolute of [path.join(directory, 'other'), 'C:\\Data', '\\\\server\\share']) expect(await service.addFolder(key, absolute)).toEqual({ ok: false, code: 'FIXED_FOLDER' });
    for (const bad of ['..', 'a/../b', 'bad:name', 'con']) expect(await service.addFolder(key, bad)).toEqual({ ok: false, code: 'INVALID_FOLDER' });
    expect(await service.setDefaultFolder(key, directory)).toEqual({ ok: false, code: 'FIXED_FOLDER' });
    expect(repository.addFolder).not.toHaveBeenCalled();
    expect(repository.setDefaultRoot).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    await service.shutdown();
  });

  it('maps a repository INVALID_FOLDER refusal to its code', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'line-attachments-invalid-'));
    const { AttachmentStorageFolderError } = await import('@line-agent/database');
    const repository = {
      ensureChatAttachmentsFolder: vi.fn().mockResolvedValue(defaultFolder), listFolders: vi.fn().mockResolvedValue([defaultFolder]),
      addFolder: vi.fn().mockRejectedValue(new AttachmentStorageFolderError('INVALID_FOLDER')), claimJobs: vi.fn().mockResolvedValue([]),
    };
    const service = new AttachmentStorageService({ repository: repository as never, messages: { getAttachment: vi.fn() } as never,
      attachmentRoot: path.join(directory, 'primary'), chatAttachmentsRoot: async () => directory! });
    expect(await service.addFolder({ accountId: 'account', chatType: 'direct', chatId: 'peer' }, 'ok')).toEqual({ ok: false, code: 'INVALID_FOLDER' });
    await service.shutdown();
  });

  it.skipIf(process.platform === 'win32')('refuses a link inside 附件 and creates nothing outside', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'line-attachments-link-'));
    const attachments = path.join(directory, 'attachments');
    const outside = path.join(directory, 'outside');
    await mkdir(attachments);
    await mkdir(outside);
    await symlink(outside, path.join(attachments, 'link'));
    const repository = { ensureChatAttachmentsFolder: vi.fn().mockResolvedValue(defaultFolder), listFolders: vi.fn().mockResolvedValue([defaultFolder]),
      addFolder: vi.fn(), claimJobs: vi.fn().mockResolvedValue([]) };
    const service = new AttachmentStorageService({ repository: repository as never, messages: { getAttachment: vi.fn() } as never,
      attachmentRoot: path.join(directory, 'primary'), chatAttachmentsRoot: async () => attachments });
    expect(await service.addFolder({ accountId: 'account', chatType: 'direct', chatId: 'peer' }, 'link/escape')).toEqual({ ok: false, code: 'REPARSE_POINT' });
    await expect(stat(path.join(outside, 'escape'))).rejects.toThrow();
    expect(repository.addFolder).not.toHaveBeenCalled();
    await service.shutdown();
  });

  it('walks the backfill pages with the cursor, ensures the default folder and marks the chat after the last page', async () => {
    const chatA = { accountId: 'account', chatType: 'group' as const, chatId: 'chat-a' };
    const chatB = { accountId: 'account', chatType: 'direct' as const, chatId: 'chat-b' };
    const repository = {
      listBackfillChatPage: vi.fn().mockResolvedValueOnce({ chats: [chatA], next: chatA }).mockResolvedValueOnce({ chats: [chatB], next: null }),
      ensureChatAttachmentsFolder: vi.fn().mockResolvedValue(defaultFolder),
      listRecoveryChats: vi.fn().mockResolvedValue([]),
      admitReadyPage: vi.fn().mockResolvedValue({ selected: 0, lastAttachmentId: null }),
      markBackfilled: vi.fn().mockResolvedValue(true),
      claimJobs: vi.fn().mockResolvedValue([]),
    };
    const service = new AttachmentStorageService({ repository: repository as never, messages: { getAttachment: vi.fn() } as never, attachmentRoot: path.join(tmpdir(), 'primary') });
    service.start();
    await vi.waitFor(() => expect(repository.markBackfilled).toHaveBeenCalledTimes(2));
    expect(repository.listBackfillChatPage).toHaveBeenNthCalledWith(1, null, expect.any(Number));
    expect(repository.listBackfillChatPage).toHaveBeenNthCalledWith(2, chatA, expect.any(Number));
    expect(repository.admitReadyPage).toHaveBeenCalledWith(chatA, 'default-1', 'secondary', null, 200);
    expect(repository.markBackfilled).toHaveBeenCalledWith(chatB, 'default-1');
    await service.shutdown();
  });

  it('recovers old year/month paths at startup for chats that are already backfilled', async () => {
    const chat = { accountId: 'account', chatType: 'group' as const, chatId: 'old-chat' };
    const repository = {
      listBackfillChatPage: vi.fn().mockResolvedValue({ chats: [], next: null }),
      listRecoveryChats: vi.fn().mockResolvedValue([chat]),
      admitReadyPage: vi.fn().mockResolvedValue({ selected: 0, lastAttachmentId: null }),
      claimJobs: vi.fn().mockResolvedValue([]),
    };
    const service = new AttachmentStorageService({ repository: repository as never, messages: { getAttachment: vi.fn() } as never, attachmentRoot: path.join(tmpdir(), 'primary') });
    service.start();
    await vi.waitFor(() => expect(repository.admitReadyPage).toHaveBeenCalledWith(chat, null, 'reclassify', null, 200));
    await service.shutdown();
  });

  it('does not mark a chat when the history walk fails', async () => {
    const chat = { accountId: 'account', chatType: 'direct' as const, chatId: 'chat' };
    const repository = {
      listBackfillChatPage: vi.fn().mockResolvedValue({ chats: [chat], next: null }), listRecoveryChats: vi.fn().mockResolvedValue([]),
      ensureChatAttachmentsFolder: vi.fn().mockResolvedValue(defaultFolder),
      admitReadyPage: vi.fn().mockRejectedValue(new Error('database down')),
      markBackfilled: vi.fn(), claimJobs: vi.fn().mockResolvedValue([]),
    };
    const onError = vi.fn();
    const service = new AttachmentStorageService({ repository: repository as never, messages: { getAttachment: vi.fn() } as never, attachmentRoot: path.join(tmpdir(), 'primary'), onError });
    service.start();
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect(repository.markBackfilled).not.toHaveBeenCalled();
    await service.shutdown();
  });

  it('admits a new attachment to 附件 even when the chat had no folder row before', async () => {
    const repository = {
      ensureChatAttachmentsFolder: vi.fn().mockResolvedValue(defaultFolder),
      listFolders: vi.fn().mockResolvedValue([defaultFolder]),
      admitReadyAttachment: vi.fn().mockResolvedValue(true),
      claimJobs: vi.fn().mockResolvedValue([]),
    };
    const service = new AttachmentStorageService({ repository: repository as never, messages: { getAttachment: vi.fn() } as never, attachmentRoot: path.join(tmpdir(), 'primary') });
    const key = { accountId: 'account', chatType: 'direct' as const, chatId: 'peer' };
    await service.onPrimaryReady(key, 'attachment-1');
    expect(repository.ensureChatAttachmentsFolder).toHaveBeenCalledWith(key);
    expect(repository.admitReadyAttachment).toHaveBeenCalledWith(key, 'attachment-1', 'default-1');
    await service.shutdown();
  });

  it('lets an idle chat change its folders while another chat copy remains held', async () => {
    let finishLookup!: (value: null) => void;
    let lookupStarted!: () => void;
    const lookupGate = new Promise<null>((resolve) => { finishLookup = resolve; });
    const started = new Promise<void>((resolve) => { lookupStarted = resolve; });
    const chatA = { accountId: 'account', chatType: 'group' as const, chatId: 'chat-a' };
    const jobB = { accountId: 'account', chatType: 'group', chatId: 'chat-b', attachmentId: 'attachment-b',
      targetKind: 'secondary', generation: 1, claimToken: 'claim-b' };
    const repository = {
      claimJobs: vi.fn().mockResolvedValueOnce([jobB]).mockResolvedValue([]), ...noBackfill,
      listFolders: vi.fn().mockResolvedValue([defaultFolder, folder('folder-1', 'classified', 'a')]),
      removeFolder: vi.fn().mockResolvedValue({ remaining: [] }),
      failClaim: vi.fn().mockResolvedValue(undefined), releaseClaim: vi.fn().mockResolvedValue(undefined),
    };
    const service = new AttachmentStorageService({ repository: repository as never,
      messages: { getAttachment: vi.fn(() => { lookupStarted(); return lookupGate; }) } as never,
      attachmentRoot: path.join(tmpdir(), 'primary') });
    service.start();
    try {
      await started;
      const result = await Promise.race([
        service.removeFolder(chatA, 'folder-1'),
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('idle chat waited on other chat')), 250)),
      ]);
      expect(result.ok).toBe(true);
      expect(repository.removeFolder).toHaveBeenCalledWith(chatA, 'folder-1');
      finishLookup(null);
      await service.shutdown();
    } finally {
      finishLookup(null);
      await service.shutdown();
    }
  });

  it('drains an old-generation active job for the same chat before removing a folder', async () => {
    let finishLookup!: (value: null) => void;
    let lookupStarted!: () => void;
    const lookupGate = new Promise<null>((resolve) => { finishLookup = resolve; });
    const started = new Promise<void>((resolve) => { lookupStarted = resolve; });
    const chat = { accountId: 'account', chatType: 'direct' as const, chatId: 'peer' };
    const job = { accountId: 'account', chatType: 'direct', chatId: 'peer', attachmentId: 'attachment-a',
      targetKind: 'secondary', generation: 1, claimToken: 'claim-a' };
    const repository = {
      claimJobs: vi.fn().mockResolvedValueOnce([job]).mockResolvedValue([]), ...noBackfill,
      listFolders: vi.fn().mockResolvedValue([defaultFolder, folder('folder-1', 'classified', 'a')]),
      removeFolder: vi.fn().mockResolvedValue({ remaining: [] }),
      failClaim: vi.fn().mockResolvedValue(undefined), completeClaim: vi.fn(), releaseClaim: vi.fn().mockResolvedValue(undefined),
    };
    const service = new AttachmentStorageService({ repository: repository as never,
      messages: { getAttachment: vi.fn(() => { lookupStarted(); return lookupGate; }) } as never,
      attachmentRoot: path.join(tmpdir(), 'primary') });
    service.start();
    try {
      await started;
      const change = service.removeFolder(chat, 'folder-1');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(repository.removeFolder).not.toHaveBeenCalled();
      finishLookup(null);
      expect((await change).ok).toBe(true);
      expect(repository.completeClaim).not.toHaveBeenCalled();
      expect(repository.removeFolder).toHaveBeenCalledOnce();
    } finally {
      finishLookup(null);
      await service.shutdown();
    }
  });

  it('fences a claim request that began before the chat was paused', async () => {
    let finishClaimRequest!: (jobs: unknown[]) => void;
    let claimRequestStarted!: () => void;
    const claimRequest = new Promise<unknown[]>((resolve) => { finishClaimRequest = resolve; });
    const started = new Promise<void>((resolve) => { claimRequestStarted = resolve; });
    const events: string[] = [];
    const chat = { accountId: 'account', chatType: 'group' as const, chatId: 'chat-a' };
    const job = { accountId: 'account', chatType: 'group', chatId: 'chat-a', attachmentId: 'attachment-a',
      targetKind: 'secondary', generation: 1, claimToken: 'claim-a' };
    const repository = {
      claimJobs: vi.fn().mockImplementationOnce(() => { claimRequestStarted(); return claimRequest; }).mockResolvedValue([]), ...noBackfill,
      releaseClaim: vi.fn().mockImplementation(async () => { events.push('release'); }),
      listFolders: vi.fn().mockResolvedValue([defaultFolder, folder('folder-1', 'classified', 'a')]),
      removeFolder: vi.fn().mockImplementation(async () => { events.push('setting'); return { remaining: [] }; }),
    };
    const getAttachment = vi.fn();
    const service = new AttachmentStorageService({ repository: repository as never,
      messages: { getAttachment } as never, attachmentRoot: path.join(tmpdir(), 'primary') });
    service.start();
    try {
      await started;
      const change = service.removeFolder(chat, 'folder-1');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(repository.removeFolder).not.toHaveBeenCalled();
      finishClaimRequest([job]);
      expect((await change).ok).toBe(true);
      expect(repository.releaseClaim).toHaveBeenCalledWith(job);
      expect(getAttachment).not.toHaveBeenCalled();
      expect(events).toEqual(['release', 'setting']);
    } finally {
      finishClaimRequest([]);
      await service.shutdown();
    }
  });
});
