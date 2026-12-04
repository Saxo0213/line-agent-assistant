import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { allPermissions, type MessageRepository } from '@line-agent/database';
import { deleteFilesInFolders, isInsideFolder, type WritableFolder } from './agent-delete-files.js';
import { McpService } from './mcp-service.js';

let root: string;
beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'delete-files-'))); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const plain = (path: string): WritableFolder => ({ path, chatFolder: false });
const chat = (path: string): WritableFolder => ({ path, chatFolder: true });
const touch = async (path: string) => { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, 'content'); return path; };

describe('deleteFilesInFolders', () => {
  it('moves a file inside a writable folder to the trash and reports deleted', async () => {
    const writable = join(root, 'writable');
    const file = await touch(join(writable, 'sub', 'a.txt'));
    const trash = vi.fn(async () => undefined);
    const output = await deleteFilesInFolders({ paths: [file], writableFolders: [plain(writable)], trash });
    expect(output.results).toEqual([{ path: file, result: 'deleted' }]);
    expect(output.counts).toEqual({ deleted: 1, outside_writable: 0, protected: 0, not_found: 0, not_file: 0, failed: 0 });
    expect(trash).toHaveBeenCalledTimes(1);
    expect(trash).toHaveBeenCalledWith(file);
  });

  it('refuses a file outside every writable folder, and a path with the same prefix as a writable folder', async () => {
    const writable = join(root, 'a');
    const outside = await touch(join(root, 'b', 'x.txt'));
    const sibling = await touch(join(root, 'ab', 'y.txt'));
    await mkdir(writable, { recursive: true });
    const trash = vi.fn(async () => undefined);
    const output = await deleteFilesInFolders({ paths: [outside, sibling, 'relative.txt'], writableFolders: [plain(writable)], trash });
    expect(output.results.map((entry) => entry.result)).toEqual(['outside_writable', 'outside_writable', 'outside_writable']);
    expect(trash).not.toHaveBeenCalled();
  });

  it('matches the folder case-insensitively on Windows and checks the path boundary', () => {
    expect(isInsideFolder('D:\\a', 'D:\\a\\b.txt')).toBe(true);
    expect(isInsideFolder('D:\\a', 'D:\\ab\\b.txt')).toBe(false);
    expect(isInsideFolder('D:\\a', 'D:\\a')).toBe(false);
    if (process.platform === 'win32') expect(isInsideFolder('D:\\Project', 'd:\\project\\File.txt')).toBe(true);
  });

  it('reports not_file for a folder and does not trash it', async () => {
    const writable = join(root, 'writable');
    await mkdir(join(writable, 'dir'), { recursive: true });
    const trash = vi.fn(async () => undefined);
    const output = await deleteFilesInFolders({ paths: [join(writable, 'dir')], writableFolders: [plain(writable)], trash });
    expect(output.results[0]?.result).toBe('not_file');
    expect(trash).not.toHaveBeenCalled();
  });

  it('reports not_found for a missing file and failed when the trash fails', async () => {
    const writable = join(root, 'writable');
    const file = await touch(join(writable, 'a.txt'));
    const trash = vi.fn(async () => { throw new Error('busy'); });
    const output = await deleteFilesInFolders({ paths: [join(writable, 'missing.txt'), file], writableFolders: [plain(writable)], trash });
    expect(output.results.map((entry) => entry.result)).toEqual(['not_found', 'failed']);
    expect(output.counts).toMatchObject({ not_found: 1, failed: 1, deleted: 0 });
  });

  it('refuses a junction inside the writable folder that points outside', async () => {
    const writable = join(root, 'writable');
    const target = join(root, 'secret');
    const secret = await touch(join(target, 'keep.txt'));
    await mkdir(writable, { recursive: true });
    await symlink(target, join(writable, 'link'), 'junction');
    const trash = vi.fn(async () => undefined);
    const output = await deleteFilesInFolders({ paths: [join(writable, 'link', 'keep.txt')], writableFolders: [plain(writable)], trash });
    expect(output.results[0]?.result).toBe('outside_writable');
    expect(trash).not.toHaveBeenCalled();
    expect(secret).toContain('keep.txt');
  });

  it('reports protected for the rule files of a chat folder and does not trash them', async () => {
    const folder = join(root, 'chat');
    const files = [join(folder, 'AGENTS.md'), join(folder, 'claude.md'), join(folder, 'rules', 'a.md'), join(folder, '.claude', 'x.json'),
      join(folder, '.codex', 'config.toml'), join(folder, 'sub', '.claude', 'y.txt')];
    for (const file of files) await touch(file);
    const normal = await touch(join(folder, 'notes.txt'));
    const nested = await touch(join(folder, 'sub', 'AGENTS.md'));
    const trash = vi.fn(async () => undefined);
    const output = await deleteFilesInFolders({ paths: [...files, normal, nested], writableFolders: [chat(folder)], trash });
    expect(output.results.map((entry) => entry.result)).toEqual([...files.map(() => 'protected'), 'deleted', 'deleted']);
    expect(trash).toHaveBeenCalledTimes(2);
    expect(output.counts).toMatchObject({ protected: 6, deleted: 2 });
  });

  it('does not apply the chat-folder protected list to a project folder', async () => {
    const project = join(root, 'project');
    const file = await touch(join(project, 'AGENTS.md'));
    const trash = vi.fn(async () => undefined);
    const output = await deleteFilesInFolders({ paths: [file], writableFolders: [plain(project)], trash });
    expect(output.results[0]?.result).toBe('deleted');
  });

  it('starts no further deletion after the stop check turns true', async () => {
    const writable = join(root, 'writable');
    const first = await touch(join(writable, 'a.txt'));
    const second = await touch(join(writable, 'b.txt'));
    let calls = 0;
    const trash = vi.fn(async () => { calls += 1; });
    const output = await deleteFilesInFolders({ paths: [first, second], writableFolders: [plain(writable)], trash, shouldStop: () => calls >= 1 });
    expect(output.results.map((entry) => entry.result)).toEqual(['deleted', 'failed']);
    expect(trash).toHaveBeenCalledTimes(1);
  });

  it('refuses every file when the job has no writable folder (a read-only folder is not in the list)', async () => {
    const readOnly = join(root, 'readonly');
    const file = await touch(join(readOnly, 'a.txt'));
    const trash = vi.fn(async () => undefined);
    const output = await deleteFilesInFolders({ paths: [file], writableFolders: [], trash });
    expect(output.results[0]?.result).toBe('outside_writable');
    expect(trash).not.toHaveBeenCalled();
  });
});

type Rpc = (method: string, params?: unknown) => Promise<{ httpStatus: number; body: Record<string, unknown> | null }>;
const toolNames = async (rpc: Rpc) =>
  ((await rpc('tools/list')).body as { result: { tools: Array<{ name: string }> } }).result.tools.map((tool) => tool.name);

function harness(writableFolders: () => Promise<WritableFolder[]>, trash = vi.fn(async () => undefined)) {
  const audits: Array<{ resultCount: number | null }> = [];
  const tokens = {
    verifyInternalAgentAccess: async () => ({ permissions: allPermissions('ALLOW'), roomHistory: false, lineSend: false, chatFolders: false, chatFolderScope: null }),
    executeForInternalAgent: async (input: { execute: (context: unknown) => Promise<{ data: unknown; resultCount?: number }> }) => {
      const executed = await input.execute({ client: {}, principalId: 'internal:chat_scoped:group:C1', authorizedAccountIds: [], ownLineNamesOnly: false });
      audits.push({ resultCount: executed.resultCount ?? null });
      return executed.data;
    },
    // The second audit row (after the effect).
    recordAudit: async (entry: { resultCount: number | null }) => { audits.push({ resultCount: entry.resultCount }); },
  } as never;
  const service = new McpService({ pool: {} as Pool, tokens, messages: {} as MessageRepository, deleteFiles: { writableFolders, trash } });
  const { token } = service.internalCapabilities.mint({ jobId: 'job-1', generation: 1, accountId: 'acc', endpointInstance: 'instance' });
  const rpc: Rpc = (method, params) => service.handleInternalJsonRpc(token, 'instance', { jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) });
  return { rpc, service, trash, audits };
}

describe('delete_files MCP tool', () => {
  it('is listed only for a job that has a writable folder', async () => {
    const withFolder = harness(async () => [plain(root)]);
    expect(await toolNames(withFolder.rpc)).toContain('delete_files');
    await withFolder.service.shutdown();
    const without = harness(async () => []);
    expect(await toolNames(without.rpc)).not.toContain('delete_files');
    await without.service.shutdown();
  });

  it('resolves the folders again at the call, trashes an inside file and audits the count of deleted files', async () => {
    const file = await touch(join(root, 'inside.txt'));
    const outside = await touch(join(tmpdir(), `delete-files-outside-${Date.now()}.txt`));
    const writable = vi.fn(async () => [plain(root)]);
    const h = harness(writable);
    const response = await h.rpc('tools/call', { name: 'delete_files', arguments: { paths: [file, outside] } });
    const result = (response.body as { result: { isError: boolean; structuredContent: { results: Array<{ result: string }>; counts: Record<string, number> } } }).result;
    expect(result.isError).toBe(false);
    expect(result.structuredContent.results.map((entry) => entry.result)).toEqual(['deleted', 'outside_writable']);
    expect(h.trash).toHaveBeenCalledTimes(1);
    expect(writable).toHaveBeenCalledWith('job-1');
    // Order: the row before the effect holds the requested count (2); the row after holds the deleted count (1).
    expect(h.audits).toEqual([{ resultCount: 2 }, { resultCount: 1 }]);
    await rm(outside, { force: true });
    await h.service.shutdown();
  });

  it('refuses the call when the job no longer has a writable folder', async () => {
    const h = harness(async () => []);
    const file = await touch(join(root, 'inside.txt'));
    const response = await h.rpc('tools/call', { name: 'delete_files', arguments: { paths: [file] } });
    expect(JSON.stringify(response.body)).toContain('PERMISSION_DENIED');
    expect(h.trash).not.toHaveBeenCalled();
    await h.service.shutdown();
  });
});
