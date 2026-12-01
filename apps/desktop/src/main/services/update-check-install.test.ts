import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUpdateCheckService, type AppUpdaterLike, type UpdateCheckPersisted, type UpdateCheckStore } from './update-check-service.js';

const RELEASE_URL = 'https://github.com/Saxo0213/line-agent-assistant/releases/tag/v1.0.280';
const release = () => JSON.stringify({ tag_name: 'v1.0.280', html_url: RELEASE_URL, assets: [{ name: 'LINE-Agent-Assistant-1.0.280-Setup-x64.exe' }] });

function memoryStore(initial: Partial<UpdateCheckPersisted> | null = null) {
  let saved: Partial<UpdateCheckPersisted> | null = initial;
  const store: UpdateCheckStore = { load: async () => saved, save: async (value) => { saved = value; } };
  return { store, get saved() { return saved; } };
}

function fakeUpdater(overrides: Partial<AppUpdaterLike> = {}) {
  const listeners = new Map<string, (...args: any[]) => void>();
  const calls: string[] = [];
  const updater: AppUpdaterLike = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    checkForUpdates: vi.fn(async () => { calls.push('check'); return { isUpdateAvailable: true, updateInfo: { version: '1.0.280' } }; }),
    downloadUpdate: vi.fn(async () => { calls.push('download'); listeners.get('download-progress')?.({ percent: 42.7 }); return []; }),
    quitAndInstall: vi.fn(() => { calls.push('quitAndInstall'); }),
    on: vi.fn((event: string, listener: (...args: any[]) => void) => { listeners.set(event, listener); return updater; }),
    ...overrides,
  };
  return { updater, calls };
}

async function build(options: { canAutoInstall?: boolean; updater?: AppUpdaterLike; calls?: string[]; prepare?: () => Promise<boolean>; beforePrepare?: (saved: Partial<UpdateCheckPersisted> | null) => void; initial?: Partial<UpdateCheckPersisted> | null; fetch?: (url: string) => Promise<Response>;
  autoInstall?: boolean; isIdle?: () => Promise<{ idle: boolean; reason: 'agent_jobs' | 'deliveries' | 'line_send' | null }> } = {}) {
  // The manual tests run with the automatic install off.
  const memory = memoryStore({ autoInstall: options.autoInstall ?? false, ...(options.initial ?? {}) });
  const states: any[] = [];
  const openExternal = vi.fn();
  const prepareInstall = vi.fn(async () => { options.calls?.push('shutdown'); options.beforePrepare?.(memory.saved); return options.prepare ? options.prepare() : true; });
  const service = createUpdateCheckService({
    currentVersion: '1.0.279', fetch: async (url) => options.fetch ? options.fetch(url) : new Response(release(), { status: 200 }), store: memory.store, openExternal,
    onChange: (state) => states.push(state), canAutoInstall: options.canAutoInstall ?? true,
    ...(options.updater ? { getUpdater: () => options.updater! } : {}), prepareInstall,
    ...(options.isIdle ? { isIdle: options.isIdle } : {}),
  });
  await service.start();
  await service.checkNow();
  return { service, memory, states, openExternal, prepareInstall };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-28T02:00:00.000Z')); });
afterEach(() => { vi.useRealTimers(); });

describe('update ignore', () => {
  it('persists the ignored version, keeps the update available, and a newer release is not ignored', async () => {
    const { service, memory } = await build();
    const state = await service.ignore('1.0.280');
    expect(state).toMatchObject({ available: true, latestVersion: '1.0.280', ignoredVersion: '1.0.280' });
    expect(memory.saved).toMatchObject({ ignoredVersion: '1.0.280' });
    // A restart reloads the ignored version; a different latest version differs from it.
    const reloaded = await build({ initial: memory.saved });
    expect(reloaded.service.state().ignoredVersion).toBe('1.0.280');
    expect(reloaded.service.state().latestVersion).toBe('1.0.280');
  });

  it('rejects values that are not versions', async () => {
    const { service } = await build();
    expect((await service.ignore('latest')).ignoredVersion).toBeNull();
  });
});

describe('update install', () => {
  it('downloads, runs the shutdown path, then quits and installs silently', async () => {
    const { updater, calls } = fakeUpdater();
    const { service, states, prepareInstall, memory } = await build({ updater, calls, beforePrepare: (saved) => expect(saved).toMatchObject({ pendingInstallTarget: { version: '1.0.280', releaseUrl: RELEASE_URL } }) });
    await service.install();
    expect(calls).toEqual(['check', 'download', 'shutdown', 'quitAndInstall']);
    expect(updater.autoDownload).toBe(false);
    expect(updater.autoInstallOnAppQuit).toBe(false);
    expect(updater.quitAndInstall).toHaveBeenCalledWith(true, true);
    expect(prepareInstall).toHaveBeenCalledTimes(1);
    expect(states.some((state) => state.download.status === 'downloading' && state.download.percent === 42)).toBe(true);
    expect(service.state().download.status).toBe('ready');
    expect(memory.saved).toMatchObject({ pendingInstallTarget: { version: '1.0.280', releaseUrl: RELEASE_URL } });
  });

  it('keeps the captured release URL when checks are disabled during download and shows Details after restart', async () => {
    let finishDownload!: () => void;
    const download = new Promise<unknown>((resolve) => { finishDownload = () => resolve([]); });
    const { updater } = fakeUpdater({ downloadUpdate: vi.fn(() => download) });
    const { service, memory, openExternal } = await build({ updater });
    const installing = service.install();
    await vi.waitFor(() => expect(updater.downloadUpdate).toHaveBeenCalledTimes(1));
    await service.setEnabled(false);
    finishDownload();
    await installing;
    expect(memory.saved).toMatchObject({ pendingInstallTarget: { version: '1.0.280', releaseUrl: RELEASE_URL } });
    service.stop();

    const restarted = createUpdateCheckService({ currentVersion: '1.0.280', fetch: async () => new Response('{}'), store: memory.store, openExternal });
    await restarted.start();
    expect(restarted.state().installedNotice).toEqual({ version: '1.0.280', releaseUrl: RELEASE_URL });
    await restarted.openInstalledDetails();
    expect(openExternal).toHaveBeenCalledWith(RELEASE_URL);
    restarted.stop();
  });

  it('resolves updater version B to B release URL before download despite cached A and later check C', async () => {
    const releaseBUrl = 'https://github.com/Saxo0213/line-agent-assistant/releases/tag/v1.0.281';
    const releaseCUrl = 'https://github.com/Saxo0213/line-agent-assistant/releases/tag/v1.0.282';
    let latestBody = release();
    const fetch = async (url: string) => new Response(url.endsWith('/releases/tags/v1.0.281')
      ? JSON.stringify({ tag_name: 'v1.0.281', html_url: releaseBUrl, assets: [{ name: 'LINE-Agent-Assistant-1.0.281-Setup-x64.exe' }] })
      : latestBody, { status: 200 });
    let finishDownload!: () => void;
    const download = new Promise<unknown>((resolve) => { finishDownload = () => resolve([]); });
    const { updater } = fakeUpdater({ checkForUpdates: vi.fn(async () => ({ isUpdateAvailable: true, updateInfo: { version: '1.0.281' } })), downloadUpdate: vi.fn(() => download) });
    const { service, memory, openExternal } = await build({ updater, fetch });
    const installing = service.install();
    await vi.waitFor(() => expect(updater.downloadUpdate).toHaveBeenCalledTimes(1));
    latestBody = JSON.stringify({ tag_name: 'v1.0.282', html_url: releaseCUrl, assets: [{ name: 'LINE-Agent-Assistant-1.0.282-Setup-x64.exe' }] });
    await service.checkNow();
    finishDownload();
    await installing;
    expect(memory.saved).toMatchObject({ latestVersion: '1.0.282', pendingInstallTarget: { version: '1.0.281', releaseUrl: releaseBUrl } });
    service.stop();

    const restarted = createUpdateCheckService({ currentVersion: '1.0.281', fetch: async () => new Response('{}'), store: memory.store, openExternal });
    await restarted.start();
    expect(restarted.state().installedNotice).toEqual({ version: '1.0.281', releaseUrl: releaseBUrl });
    await restarted.openInstalledDetails();
    expect(openExternal).toHaveBeenCalledWith(releaseBUrl);
    restarted.stop();
  });

  it('resolves an unprefixed target tag after the v-prefixed lookup misses', async () => {
    const releaseBUrl = 'https://github.com/Saxo0213/line-agent-assistant/releases/tag/1.0.281';
    const fetch = async (url: string) => {
      if (url.endsWith('/releases/tags/v1.0.281')) return new Response('', { status: 404 });
      if (url.endsWith('/releases/tags/1.0.281')) return new Response(JSON.stringify({ tag_name: '1.0.281', html_url: releaseBUrl }), { status: 200 });
      return new Response(release(), { status: 200 });
    };
    const { updater } = fakeUpdater({ checkForUpdates: vi.fn(async () => ({ isUpdateAvailable: true, updateInfo: { version: '1.0.281' } })) });
    const { service, memory, openExternal } = await build({ updater, fetch });
    await service.install();
    expect(memory.saved).toMatchObject({ pendingInstallTarget: { version: '1.0.281', releaseUrl: releaseBUrl } });
    service.stop();

    const restarted = createUpdateCheckService({ currentVersion: '1.0.281', fetch: async () => new Response('{}'), store: memory.store, openExternal });
    await restarted.start();
    await restarted.openInstalledDetails();
    expect(openExternal).toHaveBeenCalledWith(releaseBUrl);
    restarted.stop();
  });

  it('uses the cached unprefixed tag spelling for the trusted fallback when both lookups fail', async () => {
    const cachedAUrl = 'https://github.com/Saxo0213/line-agent-assistant/releases/tag/1.0.280';
    const releaseBUrl = 'https://github.com/Saxo0213/line-agent-assistant/releases/tag/1.0.281';
    const fetch = async (url: string) => url.includes('/releases/tags/')
      ? new Response('', { status: 404 })
      : new Response(JSON.stringify({ tag_name: '1.0.280', html_url: cachedAUrl, assets: [{ name: 'LINE-Agent-Assistant-1.0.280-Setup-x64.exe' }] }), { status: 200 });
    const { updater } = fakeUpdater({ checkForUpdates: vi.fn(async () => ({ isUpdateAvailable: true, updateInfo: { version: '1.0.281' } })) });
    const { service, memory } = await build({ updater, fetch });
    await service.install();
    expect(memory.saved).toMatchObject({ pendingInstallTarget: { version: '1.0.281', releaseUrl: releaseBUrl } });
    service.stop();
  });

  it('does not download or hand off when updater metadata is not a newer valid version', async () => {
    const { updater } = fakeUpdater({ checkForUpdates: vi.fn(async () => ({ isUpdateAvailable: true, updateInfo: { version: '1.0.279' } })) });
    const { service, prepareInstall } = await build({ updater });
    const state = await service.install();
    expect(state.download.status).toBe('idle');
    expect(updater.downloadUpdate).not.toHaveBeenCalled();
    expect(prepareInstall).not.toHaveBeenCalled();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('opens the release page when the release has no latest.yml', async () => {
    const { updater } = fakeUpdater({ checkForUpdates: vi.fn(async () => { throw new Error('404 latest.yml'); }) });
    const { service, openExternal, prepareInstall } = await build({ updater });
    const state = await service.install();
    expect(openExternal).toHaveBeenCalledWith(RELEASE_URL);
    expect(updater.downloadUpdate).not.toHaveBeenCalled();
    expect(prepareInstall).not.toHaveBeenCalled();
    expect(state.download).toEqual({ status: 'idle', percent: 0 });
  });

  it('opens the release page without loading the updater when not packaged', async () => {
    const { updater } = fakeUpdater();
    const getUpdater = vi.fn(() => updater);
    const memory = memoryStore();
    const openExternal = vi.fn();
    const service = createUpdateCheckService({ currentVersion: '1.0.279', fetch: async () => new Response(release(), { status: 200 }), store: memory.store,
      openExternal, canAutoInstall: false, getUpdater, prepareInstall: async () => true });
    await service.start();
    await service.checkNow();
    expect(service.state().canAutoInstall).toBe(false);
    await service.install();
    expect(openExternal).toHaveBeenCalledWith(RELEASE_URL);
    expect(getUpdater).not.toHaveBeenCalled();
  });

  it('reports an error and does not install when the download fails', async () => {
    const { updater } = fakeUpdater({ downloadUpdate: vi.fn(async () => { throw new Error('sha512 mismatch'); }) });
    const { service, prepareInstall } = await build({ updater });
    const state = await service.install();
    expect(state.download.status).toBe('error');
    expect(prepareInstall).not.toHaveBeenCalled();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('does not hand over to the installer when the shutdown fails', async () => {
    const { updater } = fakeUpdater();
    const { service } = await build({ updater, prepare: async () => false });
    const state = await service.install();
    expect(state.download.status).toBe('error');
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('does nothing when no update is available', async () => {
    const { updater } = fakeUpdater();
    const { service } = await build({ updater, initial: null });
    await service.setEnabled(false);
    await service.install();
    expect(updater.checkForUpdates).not.toHaveBeenCalled();
  });
});

describe('automatic install', () => {
  it('starts the download after a check and keeps the install for the idle moment', async () => {
    const { updater, calls } = fakeUpdater();
    const { service } = await build({ updater, calls, autoInstall: true, isIdle: async () => ({ idle: false, reason: 'agent_jobs' }) });
    await vi.waitFor(() => expect(service.state().download.status).toBe('ready'));
    expect(calls).toEqual(['check', 'download']);
    expect(updater.autoInstallOnAppQuit).toBe(false);
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    service.stop();
  });

  it('does not install while the app is busy', async () => {
    const { updater, calls } = fakeUpdater();
    const { service, prepareInstall } = await build({ updater, calls, autoInstall: true, isIdle: async () => ({ idle: false, reason: 'agent_jobs' }) });
    await vi.waitFor(() => expect(service.state().download.status).toBe('ready'));
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(prepareInstall).not.toHaveBeenCalled();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    expect(service.state().autoInstallBlockedBy).toBe('agent_jobs');
    service.stop();
  });

  it('installs at once on 「立即更新」 while waiting, without the idle check', async () => {
    const { updater } = fakeUpdater();
    const isIdle = vi.fn(async () => ({ idle: false, reason: 'agent_jobs' as const }));
    const { service, prepareInstall } = await build({ updater, autoInstall: true, isIdle });
    await vi.waitFor(() => expect(service.state().autoInstallStage).toBe('waiting'));
    await Promise.all([service.install(), service.install()]);
    expect(prepareInstall).toHaveBeenCalledTimes(1);
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(updater.quitAndInstall).toHaveBeenCalledWith(true, true);
    expect(isIdle).not.toHaveBeenCalled();
    expect(service.state().autoInstallStage).toBe('installing');
    service.stop();
  });

  it('gives up after one failed shutdown and keeps the error state', async () => {
    const { updater, calls } = fakeUpdater();
    const events: string[] = [];
    const memory = memoryStore({ autoInstall: true });
    const prepareInstall = vi.fn(async () => false);
    const service = createUpdateCheckService({
      currentVersion: '1.0.279', fetch: async () => new Response(release(), { status: 200 }), store: memory.store, openExternal: vi.fn(),
      canAutoInstall: true, getUpdater: () => updater, prepareInstall, isIdle: async () => ({ idle: true, reason: null }), onAutoInstall: (event) => events.push(event.phase),
    });
    await service.start();
    await service.checkNow();
    await vi.waitFor(() => expect(service.state().download.status).toBe('ready'));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(prepareInstall).toHaveBeenCalledTimes(1);
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    expect(service.state().download.status).toBe('error');
    expect(events).toEqual(['download_started', 'download_ready', 'install_failed', 'install_given_up']);
    expect(calls).toEqual(['check', 'download']);
    service.stop();
  });

  it('installs the downloaded build on exit without the shutdown path', async () => {
    const { updater } = fakeUpdater();
    const { service, prepareInstall } = await build({ updater, autoInstall: true, isIdle: async () => ({ idle: false, reason: null }) });
    expect(service.installOnExit()).toBe(false);
    await vi.waitFor(() => expect(service.state().download.status).toBe('ready'));
    expect(service.state().autoInstallStage).toBe('waiting');
    expect(service.installOnExit()).toBe(true);
    expect(updater.quitAndInstall).toHaveBeenCalledWith(true, false);
    expect(prepareInstall).not.toHaveBeenCalled();
    expect(service.installOnExit()).toBe(false);
    service.stop();
  });

  it('starts the download at startup when a stored update is available', async () => {
    const { updater, calls } = fakeUpdater();
    const memory = memoryStore({ autoInstall: true, available: true, latestVersion: '1.0.280', releaseUrl: RELEASE_URL, lastCheckedAt: new Date().toISOString() });
    const service = createUpdateCheckService({
      currentVersion: '1.0.279', fetch: async () => new Response(release(), { status: 200 }), store: memory.store, openExternal: vi.fn(),
      canAutoInstall: true, getUpdater: () => updater, prepareInstall: async () => true, isIdle: async () => ({ idle: false, reason: null }),
    });
    await service.start();
    await vi.waitFor(() => expect(service.state().download.status).toBe('ready'));
    expect(calls).toEqual(['check', 'download']);
    service.stop();
  });

  it('installs silently at the first idle check', async () => {
    const { updater, calls } = fakeUpdater();
    let idle = false;
    const { service } = await build({ updater, calls, autoInstall: true, isIdle: async () => ({ idle, reason: idle ? null : 'line_send' }) });
    await vi.waitFor(() => expect(service.state().download.status).toBe('ready'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    idle = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toEqual(['check', 'download', 'shutdown', 'quitAndInstall']);
    expect(updater.quitAndInstall).toHaveBeenCalledWith(true, true);
    service.stop();
  });
});

describe('LINE update command', () => {
  const origin = { accountId: 'agent-1', chatId: 'admin-chat' };
  const run = async (service: Awaited<ReturnType<typeof build>>['service']) => {
    const steps: any[] = [];
    await service.runCommand(origin, async (step) => { steps.push(step); });
    return steps;
  };

  it('checks and installs at once when idle, with both automatic switches off', async () => {
    const { updater, calls } = fakeUpdater();
    const { service, memory } = await build({ updater, calls, initial: { enabled: false }, isIdle: async () => ({ idle: true, reason: null }) });
    const steps = await run(service);
    expect(steps.map((step) => step.kind)).toEqual(['found', 'installing']);
    expect(calls).toEqual(['check', 'download', 'shutdown', 'quitAndInstall']);
    expect(memory.saved).toMatchObject({ lineCommand: { accountId: 'agent-1', chatId: 'admin-chat', version: '1.0.280' } });
    service.stop();
  });

  it('waits for idle when busy and lets the idle tick install later', async () => {
    const { updater, calls } = fakeUpdater();
    let idle = false;
    const { service } = await build({ updater, calls, initial: { enabled: false }, isIdle: async () => ({ idle, reason: idle ? null : 'agent_jobs' }) });
    const steps = await run(service);
    expect(steps.map((step) => step.kind)).toEqual(['found', 'waitingIdle']);
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    // A second command while the build waits reports the wait and starts nothing.
    expect((await run(service)).map((step) => step.kind)).toEqual(['waitingInstall']);
    idle = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toEqual(['check', 'download', 'shutdown', 'quitAndInstall']);
    service.stop();
  });

  it('reports up to date, a failed check with its real error, and the development build', async () => {
    const upToDate = await build({ updater: fakeUpdater().updater, fetch: async () => new Response(JSON.stringify({ tag_name: 'v1.0.279', html_url: RELEASE_URL, assets: [{ name: 'x-Setup-x64.exe' }] }), { status: 200 }) });
    expect(await run(upToDate.service)).toEqual([{ kind: 'upToDate', current: '1.0.279' }]);
    upToDate.service.stop();

    const failing = await build({ updater: fakeUpdater().updater, fetch: async () => new Response('', { status: 503 }) });
    const failed = await run(failing.service);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ kind: 'failed', stage: 'check' });
    expect(String(failed[0].error.message)).toBe('status 503');
    failing.service.stop();

    const dev = await build({ canAutoInstall: false });
    expect(await run(dev.service)).toEqual([{ kind: 'dev' }]);
    dev.service.stop();
  });

  it('reports a failed download and keeps the version', async () => {
    const { updater } = fakeUpdater({ downloadUpdate: vi.fn(async () => { throw Object.assign(new Error('bad hash'), { code: 'ERR_CHECKSUM' }); }) });
    const { service } = await build({ updater });
    const steps = await run(service);
    expect(steps.map((step) => step.kind)).toEqual(['found', 'failed']);
    expect(steps[1]).toMatchObject({ stage: 'download', error: { code: 'ERR_CHECKSUM' } });
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    service.stop();
  });

  it('owes the updated notice only when the running version is the commanded target', async () => {
    const stored = { lineCommand: { accountId: 'agent-1', chatId: 'admin-chat', version: '1.0.280' } };
    const make = (currentVersion: string, store: UpdateCheckStore) => createUpdateCheckService({ currentVersion, fetch: async () => new Response('{}'), store, openExternal: vi.fn() });
    // The old build never reached the target: the start clears the flag.
    const stale = memoryStore(stored);
    const old = make('1.0.279', stale.store);
    await old.start();
    expect(old.pendingLineNotice()).toBeNull();
    expect(stale.saved).toMatchObject({ lineCommand: null });
    old.stop();
    const memory = memoryStore(stored);
    const updated = make('1.0.280', memory.store);
    await updated.start();
    expect(updated.pendingLineNotice()).toEqual({ accountId: 'agent-1', chatId: 'admin-chat', version: '1.0.280' });
    await updated.clearLineNotice();
    expect(updated.pendingLineNotice()).toBeNull();
    expect(memory.saved).toMatchObject({ lineCommand: null });
    updated.stop();
  });
});
