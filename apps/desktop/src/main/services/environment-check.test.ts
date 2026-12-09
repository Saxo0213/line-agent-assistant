import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { AGY_INSTALL_URL, EnvironmentCheckService, GIT_DOWNLOAD_URL, INSTALL_SCRIPTS, visiblePowerShellArguments } from './environment-check.js';

const BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
const GIT_EXE = 'C:\\Program Files\\Git\\cmd\\git.exe';

function service(overrides: Partial<ConstructorParameters<typeof EnvironmentCheckService>[0]> = {}) {
  const ok = async () => ({ status: 'ok' as const });
  return new EnvironmentCheckService({
    env: {}, refreshPath: async () => undefined, chrome: ok, lineExtension: ok, lineDesktop: ok,
    providerStatus: async () => ({ status: 'authenticated' }), agyInstall: async () => ({ installed: true, version: '1.5.26' }),
    openExternal: async () => undefined, onChange: () => undefined,
    runVersion: async () => 'v24.0.0', ...overrides,
  });
}

describe('AGY environment item', () => {
  it('is listed last, ok with a version when installed, and missing when not', async () => {
    const installed = await service().check();
    expect(installed.items.map((item) => item.id)).toEqual(['chrome', 'lineExtension', 'lineDesktop', 'nodejs', 'git', 'claude', 'codex', 'agy']);
    expect(installed.items.find((item) => item.id === 'agy')).toEqual({ id: 'agy', status: 'ok', version: '1.5.26' });
    const missing = await service({ agyInstall: async () => ({ installed: false }) }).check();
    expect(missing.items.find((item) => item.id === 'agy')?.status).toBe('missing');
    const failing = await service({ agyInstall: async () => { throw new Error('x'); } }).check();
    expect(failing.items.find((item) => item.id === 'agy')?.status).toBe('unknown');
  });
  it('opens the install page and starts no install window', async () => {
    const spawnVisible = vi.fn();
    const openExternal = vi.fn(async () => undefined);
    expect(await service({ spawnVisible, openExternal }).install('agy')).toBe(true);
    expect(openExternal).toHaveBeenCalledWith(AGY_INSTALL_URL);
    expect(spawnVisible).not.toHaveBeenCalled();
  });
});

describe('Git for Windows environment item', () => {
  it('is listed after nodejs and before claude, and is ok with a version when bash.exe exists', async () => {
    const runVersion = vi.fn(async (file: string) => (file === GIT_EXE ? 'git version 2.47.1.windows.1' : 'v24.0.0'));
    const result = await service({ isFile: (path) => path === BASH, runVersion }).check();
    expect(result.items.map((item) => item.id)).toEqual(['chrome', 'lineExtension', 'lineDesktop', 'nodejs', 'git', 'claude', 'codex', 'agy']);
    expect(result.items.find((item) => item.id === 'git')).toEqual({ id: 'git', status: 'ok', version: '2.47.1.windows.1' });
  });

  it('is missing when no bash.exe exists', async () => {
    const result = await service({ isFile: () => false }).check();
    expect(result.items.find((item) => item.id === 'git')?.status).toBe('missing');
  });

  it('stays ok with no version when git.exe does not run', async () => {
    const runVersion = vi.fn(async (file: string) => { if (file === GIT_EXE) return null; return 'v24.0.0'; });
    const result = await service({ isFile: (path) => path === BASH, runVersion }).check();
    expect(result.items.find((item) => item.id === 'git')).toEqual({ id: 'git', status: 'ok', version: null });
  });

  it('installs with winget in a visible window when winget exists', async () => {
    const spawnVisible = vi.fn(() => new EventEmitter() as ChildProcess);
    const openExternal = vi.fn(async () => undefined);
    expect(await service({ spawnVisible, openExternal }).install('git')).toBe(true);
    expect(spawnVisible).toHaveBeenCalledWith(INSTALL_SCRIPTS.git);
    expect(INSTALL_SCRIPTS.git).toContain('winget install --id Git.Git -e');
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('opens the download page when winget is missing', async () => {
    const spawnVisible = vi.fn();
    const openExternal = vi.fn(async () => undefined);
    const runVersion = async (file: string) => (file === 'winget.exe' ? null : 'v24.0.0');
    expect(await service({ spawnVisible, openExternal, runVersion }).install('git')).toBe(true);
    expect(openExternal).toHaveBeenCalledWith(GIT_DOWNLOAD_URL);
    expect(spawnVisible).not.toHaveBeenCalled();
  });

  it('returns false for a second install while the window is open, and calls onChange when it closes', async () => {
    const child = new EventEmitter() as ChildProcess;
    const onChange = vi.fn();
    const target = service({ spawnVisible: () => child, onChange });
    expect(await target.install('git')).toBe(true);
    expect(await target.install('git')).toBe(false);
    child.emit('exit', 0);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(await target.install('git')).toBe(true);
  });
});

describe('visiblePowerShellArguments', () => {
  it('starts a new console with Start-Process, -NoExit, -EncodedCommand and -Wait from a hidden parent', () => {
    const script = "Write-Host '正在安裝'; winget install --id Git.Git -e";
    const args = visiblePowerShellArguments(script);
    expect(args.slice(0, 5)).toEqual(['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command']);
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    expect(args[5]).toBe(`Start-Process powershell.exe -ArgumentList '-NoProfile','-NoExit','-EncodedCommand','${encoded}' -Wait`);
    expect(args).toHaveLength(6);
  });
});
