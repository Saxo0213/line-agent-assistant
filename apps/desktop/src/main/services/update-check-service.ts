import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isTrustedReleaseUrl, UPDATE_RELEASES_FALLBACK_URL, UPDATE_RELEASES_URL_PREFIX, UPDATE_REPO_NAME, UPDATE_REPO_OWNER, type UpdateCheckState } from '../../update-check-protocol.js';

export const UPDATE_CHECK_API_URL = `https://api.github.com/repos/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases/latest`;
const releaseApiUrlForTag = (tag: string) => `https://api.github.com/repos/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases/tags/${tag}`;
export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const UPDATE_CHECK_STARTUP_DELAY_MS = 60 * 1000;
export const UPDATE_CHECK_ENABLE_DELAY_MS = 3 * 1000;
export const UPDATE_CHECK_TIMEOUT_MS = 15 * 1000;
export const UPDATE_CHECK_MAX_BYTES = 1024 * 1024;
const INSTALLER_ASSET = /Setup-x64\.exe$/;

type Triple = readonly [number, number, number];

/** Strict `x.y.z` with an optional leading `v`; anything else is not a version. */
export function parseReleaseVersion(value: unknown): Triple | null {
  if (typeof value !== 'string') return null;
  const match = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(value.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function isNewerVersion(candidate: Triple, current: Triple): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (candidate[index]! !== current[index]!) return candidate[index]! > current[index]!;
  }
  return false;
}

export type UpdateCheckPersisted = {
  enabled: boolean;
  lastCheckedAt: string | null;
  lastCheckFailed: boolean;
  latestVersion: string | null;
  releaseUrl: string | null;
  available: boolean;
  ignoredVersion: string | null;
  pendingInstallTarget: { version: string; releaseUrl: string } | null;
  installedNotice: { version: string; releaseUrl: string } | null;
  /** Download in the background and install when idle. A stored file without this field means true. */
  autoInstall: boolean;
  /** Version that ran when an automatic download became ready; read once at the next start to record `installed`. */
  autoInstallFrom: string | null;
  /** Set when the install was requested by the LINE `/更新` command: the reply target and the target version. Read after the restart to send "updated", then cleared. */
  lineCommand: UpdateLineNotice | null;
  /** The packaged version that ran at the last start. A higher version at the next start means an update finished. */
  lastRunVersion: string | null;
  /** The version of a finished update whose notice to the Primary Admin is not sent yet. Cleared before the send. */
  adminNotice: string | null;
};

/**
 * What a start does with the stored last running version.
 * A development build stores and notifies nothing. A start with no stored version stores the current one and notifies nothing.
 * A higher version notifies once. The same or a lower version only stores the current one.
 */
export function decideUpdateAdminNotice(input: { packaged: boolean; current: Triple | null; lastRunVersion: string | null }):
  { lastRunVersion: string | null; notify: boolean } {
  const { packaged, current, lastRunVersion } = input;
  if (!packaged || !current) return { lastRunVersion, notify: false };
  const last = parseReleaseVersion(lastRunVersion);
  return { lastRunVersion: current.join('.'), notify: last !== null && isNewerVersion(current, last) };
}

/** Where the LINE `/更新` command replies, and the version that the command installs. */
export type UpdateLineNotice = { accountId: string; chatId: string; version: string };
export type UpdateCommandOrigin = { accountId: string; chatId: string };
export type UpdateCommandStage = 'check' | 'download' | 'install';
/** One step of the LINE `/更新` flow. The command service turns each step into one reply. */
export type UpdateCommandStep =
  | { kind: 'dev' }
  | { kind: 'upToDate'; current: string }
  | { kind: 'checking' }
  | { kind: 'downloading'; version: string | null; percent: number }
  | { kind: 'waitingInstall'; version: string | null }
  | { kind: 'installRunning'; version: string | null }
  | { kind: 'found'; version: string; current: string }
  | { kind: 'installing'; version: string }
  | { kind: 'waitingIdle'; version: string }
  /** `error` keeps the real error object; the command service reads its code. */
  | { kind: 'failed'; stage: UpdateCommandStage; error: unknown };

function parseLineNotice(value: unknown): UpdateLineNotice | null {
  if (typeof value !== 'object' || value === null) return null;
  const { accountId, chatId, version } = value as Record<string, unknown>;
  const parsed = parseReleaseVersion(version);
  if (typeof accountId !== 'string' || accountId === '' || typeof chatId !== 'string' || chatId === '' || !parsed) return null;
  return { accountId, chatId, version: parsed.join('.') };
}
export const DEFAULT_PERSISTED: UpdateCheckPersisted = { enabled: true, autoInstall: true, autoInstallFrom: null, lineCommand: null, lastRunVersion: null, adminNotice: null, lastCheckedAt: null, lastCheckFailed: false, latestVersion: null, releaseUrl: null, available: false, ignoredVersion: null, pendingInstallTarget: null, installedNotice: null };

/** The slice of electron-updater's AppUpdater that the service drives; injected so tests never touch the real updater. */
export type AppUpdaterLike = {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  checkForUpdates(): Promise<{ isUpdateAvailable?: boolean; updateInfo?: { version?: string } } | null>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: string, listener: (...args: any[]) => void): unknown;
};

/** One step of the automatic install, for the system records. `error` keeps the real error object; the sink reads its code. */
export type AutoInstallEvent = {
  phase: 'download_started' | 'download_ready' | 'download_failed' | 'install_started' | 'install_failed' | 'install_given_up' | 'installed';
  /** The target version; for `installed`, the version that now runs. */
  version: string | null;
  /** Only for `installed`: the version before the install. */
  fromVersion?: string | null;
  /** True when the step ran in the exit path. */
  viaExit?: boolean;
  /** True when the user started the install with 「立即更新」 and skipped the idle check. */
  manual?: boolean;
  error?: unknown;
};
export const AUTO_INSTALL_IDLE_INTERVAL_MS = 60 * 1000;

export type UpdateCheckStore = { load(): Promise<Partial<UpdateCheckPersisted> | null>; save(value: UpdateCheckPersisted): Promise<void> };

export function createFileUpdateCheckStore(filePath: string): UpdateCheckStore {
  return {
    async load() {
      try {
        const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'));
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Partial<UpdateCheckPersisted> : null;
      } catch { return null; }
    },
    async save(value) {
      const temp = `${filePath}.tmp`;
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(temp, JSON.stringify(value), 'utf8');
      await rename(temp, filePath);
    },
  };
}

type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;
type Options = {
  currentVersion: string;
  fetch: FetchLike;
  store: UpdateCheckStore;
  openExternal: (url: string) => Promise<void> | void;
  onChange?: (state: UpdateCheckState) => void;
  now?: () => number;
  userAgent?: string;
  /** False when not packaged: 「更新」 opens the release page instead of installing. */
  canAutoInstall?: boolean;
  /** True for a packaged build. Only a packaged build stores the last running version and owes the Primary Admin an "updated" notice. */
  packaged?: boolean;
  /** Lazily creates the updater (electron-updater is only loaded when an install starts). */
  getUpdater?: () => AppUpdaterLike;
  /** Runs the normal service shutdown (PostgreSQL, workers, agents) and resolves true when it is safe to hand over to the installer. */
  prepareInstall?: () => Promise<boolean>;
  /** `idle` is true when no Agent job is queued or running and no LINE send is pending. The automatic install waits for true. `reason` names the first busy cause when `idle` is false. */
  isIdle?: () => Promise<{ idle: boolean; reason: UpdateCheckState['autoInstallBlockedBy'] }>;
  /** Receives each step of the automatic download and install. */
  onAutoInstall?: (event: AutoInstallEvent) => void;
  idleIntervalMs?: number;
};

async function readCappedText(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > UPDATE_CHECK_MAX_BYTES) throw new Error('response too large');
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (text.length > UPDATE_CHECK_MAX_BYTES) throw new Error('response too large');
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > UPDATE_CHECK_MAX_BYTES) { await reader.cancel().catch(() => undefined); throw new Error('response too large'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createUpdateCheckService(options: Options) {
  const now = options.now ?? Date.now;
  const current = parseReleaseVersion(options.currentVersion);
  let persisted: UpdateCheckPersisted = { ...DEFAULT_PERSISTED };
  let checking = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  let saves: Promise<void> = Promise.resolve();
  let download: UpdateCheckState['download'] = { status: 'idle', percent: 0 };
  let installing = false;
  let updater: AppUpdaterLike | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTarget: AppUpdaterLike | undefined;
  let installStage: UpdateCheckState['autoInstallStage'] = 'none';
  let installStarted = false;
  /** True from the start of `runInstall` until it ends; blocks a second install path (idle tick or click). */
  let installBusy = false;
  let blockedBy: UpdateCheckState['autoInstallBlockedBy'] = null;
  let stopped = false;
  /** True while a LINE `/更新` run owns the check and the download; the automatic download waits. */
  let commandRunning = false;
  /** True from the command's download until the install ends or fails; lets the idle tick and the exit install run when the settings turn the automatic path off. */
  let commandRun = false;
  /** The real error of the last failed check, for the command reply. */
  let lastCheckError: unknown;
  const canAutoInstall = options.canAutoInstall === true && options.getUpdater !== undefined;

  const state = (): UpdateCheckState => ({
    enabled: persisted.enabled,
    autoInstall: persisted.autoInstall,
    autoInstallStage: installStage,
    autoInstallBlockedBy: installStage === 'waiting' ? blockedBy : null,
    checking,
    lastCheckedAt: persisted.lastCheckedAt,
    lastCheckFailed: persisted.lastCheckFailed,
    latestVersion: persisted.enabled ? persisted.latestVersion : null,
    releaseUrl: persisted.enabled ? persisted.releaseUrl : null,
    available: persisted.enabled && persisted.available,
    installedNotice: persisted.installedNotice,
    ignoredVersion: persisted.ignoredVersion,
    download: { ...download },
    canAutoInstall,
  });
  const publish = () => { try { options.onChange?.(state()); } catch { /* A broken listener must not break checks. */ } };
  const save = (): Promise<void> => {
    const snapshot = { ...persisted };
    saves = saves.then(() => options.store.save(snapshot)).catch(() => undefined);
    return saves;
  };
  const persistNow = async (): Promise<void> => {
    const snapshot = { ...persisted };
    const write = saves.then(() => options.store.save(snapshot));
    saves = write.catch(() => undefined);
    await write;
  };
  const clearTimer = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined; } };
  const schedule = (delay: number) => {
    clearTimer();
    if (!persisted.enabled) return;
    timer = setTimeout(() => { timer = undefined; void check(); }, Math.max(0, delay));
    (timer as { unref?: () => void }).unref?.();
  };
  const scheduleFromLastCheck = () => {
    const last = persisted.lastCheckedAt ? Date.parse(persisted.lastCheckedAt) : Number.NaN;
    const elapsed = now() - last;
    schedule(Number.isFinite(last) && elapsed >= 0 && elapsed < UPDATE_CHECK_INTERVAL_MS ? UPDATE_CHECK_INTERVAL_MS - elapsed : UPDATE_CHECK_STARTUP_DELAY_MS);
  };

  async function openReleasePage(): Promise<boolean> {
    const url = state().available ? persisted.releaseUrl : null;
    if (!isTrustedReleaseUrl(url)) return false;
    try { await options.openExternal(url); return true; } catch { return false; }
  }

  async function openInstalledDetails(): Promise<UpdateCheckState> {
    const notice = persisted.installedNotice;
    if (!notice || !isTrustedReleaseUrl(notice.releaseUrl)) return state();
    try {
      await options.openExternal(notice.releaseUrl);
      persisted = { ...persisted, installedNotice: null };
      try { await persistNow(); }
      catch { persisted = { ...persisted, installedNotice: notice }; }
      publish();
    } catch { /* Keep the notice so the user can retry. */ }
    return state();
  }

  function ensureUpdater(): AppUpdaterLike {
    if (updater) return updater;
    const created = options.getUpdater!();
    created.autoDownload = false;
    created.autoInstallOnAppQuit = false;
    // electron-updater emits 'error' besides rejecting; an emitter without a listener would throw.
    created.on('error', () => undefined);
    created.on('download-progress', (progress: { percent?: number }) => {
      const percent = Math.min(100, Math.max(0, Math.floor(Number(progress?.percent) || 0)));
      if (download.status !== 'downloading' || percent === download.percent) return;
      download = { status: 'downloading', percent };
      publish();
    });
    updater = created;
    return created;
  }

  /** Asks electron-updater for the target build and validates it against the checked release. Throws when the build cannot be installed. */
  async function resolveInstallTarget(): Promise<{ target: AppUpdaterLike; installerTarget: { readonly version: string; readonly releaseUrl: string } }> {
    const target = ensureUpdater();
    const result = await target.checkForUpdates();
    // Releases without latest.yml reject here (404); an updater that sees no newer build resolves without an update.
    if (!result || result.isUpdateAvailable === false) throw new Error('no updater metadata');
    const updaterVersion = parseReleaseVersion(result.updateInfo?.version);
    if (result.updateInfo?.version !== undefined && (!updaterVersion || !current || !isNewerVersion(updaterVersion, current))) throw new Error('invalid updater target');
    const installerVersion = updaterVersion?.join('.') ?? persisted.latestVersion;
    const installerParsed = parseReleaseVersion(installerVersion);
    if (!installerVersion || !installerParsed || !current || !isNewerVersion(installerParsed, current)
      || !isTrustedReleaseUrl(persisted.releaseUrl)) throw new Error('invalid installer target');
    const releaseUrl = await resolveReleaseUrl(installerVersion);
    if (!isTrustedReleaseUrl(releaseUrl)) throw new Error('invalid installer release URL');
    return { target, installerTarget: Object.freeze({ version: installerVersion, releaseUrl }) };
  }

  const emitAuto = (event: AutoInstallEvent) => { try { options.onAutoInstall?.(event); } catch { /* A broken sink must not break the update. */ } };
  const clearIdleTimer = () => { if (idleTimer !== undefined) { clearTimeout(idleTimer); idleTimer = undefined; } };
  const autoActive = () => canAutoInstall && (commandRun || (persisted.enabled && persisted.autoInstall));
  const scheduleIdleCheck = () => {
    clearIdleTimer();
    if (stopped) return;
    idleTimer = setTimeout(() => { idleTimer = undefined; void idleTick(); }, options.idleIntervalMs ?? AUTO_INSTALL_IDLE_INTERVAL_MS);
    (idleTimer as { unref?: () => void }).unref?.();
  };
  const giveUpAutoInstall = (target: AppUpdaterLike) => {
    target.autoInstallOnAppQuit = false;
    idleTarget = undefined;
    installStage = 'none';
    blockedBy = null;
    installing = false;
    commandRun = false;
    download = { status: 'error', percent: 0 };
    publish();
  };
  const autoVersion = () => persisted.pendingInstallTarget?.version ?? persisted.latestVersion;

  /**
   * The install steps of the automatic path: normal shutdown, then the silent installer. One failure ends the automatic path.
   * The idle tick and 「立即更新」 both call this; `manual` only marks the system records.
   */
  async function runInstall(target: AppUpdaterLike, manual: boolean): Promise<{ failed: false } | { failed: true; error: unknown }> {
    if (installBusy || installStarted) return { failed: false };
    installBusy = true;
    clearIdleTimer();
    const via = manual ? { manual: true } : {};
    try {
      let prepared = false;
      let failure: unknown;
      try { prepared = options.prepareInstall ? await options.prepareInstall() : false; } catch (error) { failure = error; }
      if (!prepared) {
        const error = failure ?? Object.assign(new Error('shutdown failed'), { code: 'UPDATE_PREPARE_INSTALL_FAILED' });
        emitAuto({ phase: 'install_failed', version: autoVersion(), ...via, error });
        emitAuto({ phase: 'install_given_up', version: autoVersion(), ...via });
        giveUpAutoInstall(target);
        return { failed: true, error };
      }
      installStage = 'installing';
      installStarted = true;
      blockedBy = null;
      publish();
      emitAuto({ phase: 'install_started', version: autoVersion(), ...via });
      try { target.quitAndInstall(true, true); }
      catch (error) {
        emitAuto({ phase: 'install_failed', version: autoVersion(), ...via, error });
        emitAuto({ phase: 'install_given_up', version: autoVersion(), ...via });
        installStarted = false;
        giveUpAutoInstall(target);
        return { failed: true, error };
      }
      return { failed: false };
    } finally { installBusy = false; }
  }

  /** Runs every 60 s after an automatic download is ready: installs through the normal shutdown only when the app is idle. */
  async function idleTick(): Promise<void> {
    const target = idleTarget;
    if (!target || stopped || installBusy) return;
    if (!autoActive()) { target.autoInstallOnAppQuit = false; idleTarget = undefined; installStage = 'none'; blockedBy = null; installing = false; download = { status: 'idle', percent: 0 }; publish(); return; }
    let result: { idle: boolean; reason: UpdateCheckState['autoInstallBlockedBy'] } = { idle: false, reason: null };
    try { if (options.isIdle) result = await options.isIdle(); } catch { result = { idle: false, reason: null }; }
    // A click on 「立即更新」 can start the install while the idle check runs.
    if (stopped || installBusy || installStarted || idleTarget !== target) return;
    const reason = result.idle ? null : result.reason;
    if (reason !== blockedBy) { blockedBy = reason; publish(); }
    if (!result.idle) { scheduleIdleCheck(); return; }
    await runInstall(target, false);
  }

  /** 「立即更新」 while the downloaded build waits for idle: installs at once and skips the idle check. */
  async function installNow(): Promise<UpdateCheckState> {
    const target = idleTarget;
    if (target && !stopped && installStage === 'waiting') await runInstall(target, true);
    return state();
  }

  /** Starts the background download of a newer version with the same progress state as 「更新」. Never opens the release page; a failure waits for the next check. */
  async function autoDownload(origin?: UpdateCommandOrigin): Promise<{ failed: false } | { failed: true; error: unknown }> {
    installing = true;
    installStarted = false;
    download = { status: 'downloading', percent: 0 };
    publish();
    let target: AppUpdaterLike | undefined;
    let installerTarget: { readonly version: string; readonly releaseUrl: string } | undefined;
    try {
      ({ target, installerTarget } = await resolveInstallTarget());
      emitAuto({ phase: 'download_started', version: installerTarget.version });
      await target.downloadUpdate();
      persisted = { ...persisted, pendingInstallTarget: installerTarget, autoInstallFrom: current ? current.join('.') : null,
        ...(origin ? { lineCommand: { accountId: origin.accountId, chatId: origin.chatId, version: installerTarget.version } } : {}) };
      await persistNow();
    } catch (error) {
      if (target) target.autoInstallOnAppQuit = false;
      installing = false;
      download = { status: 'error', percent: 0 };
      publish();
      emitAuto({ phase: 'download_failed', version: installerTarget?.version ?? persisted.latestVersion, error });
      return { failed: true, error };
    }
    download = { status: 'ready', percent: 100 };
    // autoInstallOnAppQuit stays false: the explicit installOnExit (called by Main at exit) is the only quit path, so the build never installs twice.
    idleTarget = target;
    installStage = 'waiting';
    blockedBy = null;
    publish();
    emitAuto({ phase: 'download_ready', version: installerTarget!.version });
    scheduleIdleCheck();
    return { failed: false };
  }

  /**
   * Called by Main at exit, after the services have drained and before app.exit(0), which does not run the updater's own on-quit install.
   * Installs the automatically downloaded build; returns false when there is nothing to install or the install did not start.
   */
  function installOnExit(): boolean {
    const target = idleTarget;
    if (!target || installStarted || !autoActive()) return false;
    installStarted = true;
    emitAuto({ phase: 'install_started', version: autoVersion(), viaExit: true });
    try { target.quitAndInstall(true, false); return true; }
    catch (error) {
      installStarted = false;
      emitAuto({ phase: 'install_failed', version: autoVersion(), viaExit: true, error });
      return false;
    }
  }

  function maybeAutoDownload(): void {
    if (!autoActive() || stopped || installing || commandRunning || !persisted.available || download.status !== 'idle') return;
    if (!persisted.latestVersion || persisted.ignoredVersion === persisted.latestVersion) return;
    void autoDownload();
  }

  async function fetchLatest(): Promise<{ version: string; url: string; available: boolean }> {
    if (!current) throw new Error('invalid current version');
    const controller = new AbortController();
    const abort = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS);
    try {
      const response = await options.fetch(UPDATE_CHECK_API_URL, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': options.userAgent ?? 'LINE-Agent-Assistant-UpdateCheck' },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`status ${response.status}`);
      const body: unknown = JSON.parse(await readCappedText(response));
      if (typeof body !== 'object' || body === null) throw new Error('invalid release');
      const release = body as { tag_name?: unknown; html_url?: unknown; assets?: unknown };
      const latest = parseReleaseVersion(release.tag_name);
      if (!latest) throw new Error('invalid tag');
      const hasInstaller = Array.isArray(release.assets)
        && release.assets.some((asset) => typeof asset === 'object' && asset !== null && typeof (asset as { name?: unknown }).name === 'string' && INSTALLER_ASSET.test((asset as { name: string }).name));
      return {
        version: latest.join('.'),
        url: isTrustedReleaseUrl(release.html_url) ? release.html_url : UPDATE_RELEASES_FALLBACK_URL,
        available: hasInstaller && isNewerVersion(latest, current),
      };
    } finally { clearTimeout(abort); }
  }

  async function resolveReleaseUrl(version: string): Promise<string> {
    const tagVersion = (url: unknown) => {
      if (!isTrustedReleaseUrl(url)) return null;
      const suffix = url.slice(UPDATE_RELEASES_URL_PREFIX.length);
      return suffix.startsWith('tag/') ? parseReleaseVersion(suffix.slice(4))?.join('.') ?? null : null;
    };
    const cachedVersion = parseReleaseVersion(persisted.latestVersion)?.join('.');
    if (cachedVersion === version && tagVersion(persisted.releaseUrl) === version) return persisted.releaseUrl!;
    const cachedTag = isTrustedReleaseUrl(persisted.releaseUrl)
      ? persisted.releaseUrl.slice(UPDATE_RELEASES_URL_PREFIX.length) : '';
    const fallbackPrefix = cachedTag.startsWith('tag/v') ? 'v' : '';
    const fallback = `${UPDATE_RELEASES_URL_PREFIX}tag/${fallbackPrefix}${version}`;
    for (const tag of [`v${version}`, version]) {
      const controller = new AbortController();
      const abort = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS);
      try {
        const response = await options.fetch(releaseApiUrlForTag(tag), {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': options.userAgent ?? 'LINE-Agent-Assistant-UpdateCheck' },
          signal: controller.signal,
        });
        if (!response.ok) continue;
        const body: unknown = JSON.parse(await readCappedText(response));
        if (typeof body !== 'object' || body === null) continue;
        const release = body as { tag_name?: unknown; html_url?: unknown };
        if (parseReleaseVersion(release.tag_name)?.join('.') !== version || tagVersion(release.html_url) !== version) continue;
        return release.html_url as string;
      } catch { /* Try the other supported tag spelling, then use the trusted version-specific fallback. */ }
      finally { clearTimeout(abort); }
    }
    return fallback;
  }

  async function check(): Promise<UpdateCheckState> {
    if (checking) return state();
    checking = true;
    publish();
    try {
      const result = await fetchLatest();
      persisted = { ...persisted, lastCheckedAt: new Date(now()).toISOString(), lastCheckFailed: false,
        latestVersion: result.version, releaseUrl: result.url, available: result.available };
      if (download.status === 'error' && !installing) download = { status: 'idle', percent: 0 };
      lastCheckError = undefined;
    } catch (error) {
      lastCheckError = error;
      persisted = { ...persisted, lastCheckedAt: new Date(now()).toISOString(), lastCheckFailed: true };
    }
    checking = false;
    await save();
    schedule(UPDATE_CHECK_INTERVAL_MS);
    publish();
    maybeAutoDownload();
    return state();
  }

  /**
   * The LINE `/更新` flow: check now (ignores the automatic check setting), download through the automatic path, then install at once when idle.
   * When busy, the existing idle tick installs later. Each step goes to `report`; a failed `report` never stops the update.
   */
  async function runCommand(origin: UpdateCommandOrigin, report: (step: UpdateCommandStep) => Promise<void> | void): Promise<void> {
    const say = async (step: UpdateCommandStep) => { try { await report(step); } catch { /* The reply is best effort. */ } };
    if (!canAutoInstall || !current || stopped) { await say({ kind: 'dev' }); return; }
    const currentVersion = current.join('.');
    if (installBusy || installStarted || installStage === 'installing') { await say({ kind: 'installRunning', version: autoVersion() }); return; }
    if (installing && installStage === 'waiting') { await say({ kind: 'waitingInstall', version: autoVersion() }); return; }
    if (installing) { await say({ kind: 'downloading', version: autoVersion(), percent: download.percent }); return; }
    if (checking || commandRunning) { await say({ kind: 'checking' }); return; }
    commandRunning = true;
    try {
      await check();
      if (persisted.lastCheckFailed) { await say({ kind: 'failed', stage: 'check', error: lastCheckError ?? new Error('check failed') }); return; }
      if (!persisted.available) {
        const latest = parseReleaseVersion(persisted.latestVersion);
        // A newer release without an installer file cannot be installed; do not report it as up to date.
        if (latest && isNewerVersion(latest, current)) {
          await say({ kind: 'failed', stage: 'check', error: Object.assign(new Error('no installer asset'), { code: 'UPDATE_NO_INSTALLER' }) });
        } else await say({ kind: 'upToDate', current: currentVersion });
        return;
      }
      const version = persisted.latestVersion!;
      await say({ kind: 'found', version, current: currentVersion });
      commandRun = true;
      const downloaded = await autoDownload(origin);
      if (downloaded.failed) { commandRun = false; await say({ kind: 'failed', stage: 'download', error: downloaded.error }); return; }
      const target = idleTarget;
      if (!target) return;
      let idle = false;
      try { idle = options.isIdle ? (await options.isIdle()).idle : false; } catch { idle = false; }
      // The idle tick can have started the install while the idle check ran.
      if (!idle || installBusy || installStarted || stopped) { await say({ kind: 'waitingIdle', version: autoVersion() ?? version }); return; }
      await say({ kind: 'installing', version: autoVersion() ?? version });
      const installed = await runInstall(target, false);
      if (installed.failed) await say({ kind: 'failed', stage: 'install', error: installed.error });
    } finally { commandRunning = false; }
  }

  return {
    state,
    runCommand,
    /** The "updated" reply that the LINE command still owes after a restart: only when the running version is the commanded target. */
    pendingLineNotice(): UpdateLineNotice | null {
      return persisted.lineCommand && current && persisted.lineCommand.version === current.join('.') ? { ...persisted.lineCommand } : null;
    },
    /** The version of a finished update that the Primary Admin has not been told about, or null. */
    pendingAdminNotice(): { version: string } | null {
      return persisted.adminNotice && current && persisted.adminNotice === current.join('.') ? { version: persisted.adminNotice } : null;
    },
    async clearAdminNotice(): Promise<void> {
      if (!persisted.adminNotice) return;
      persisted = { ...persisted, adminNotice: null };
      await persistNow();
    },
    async clearLineNotice(): Promise<void> {
      if (!persisted.lineCommand) return;
      persisted = { ...persisted, lineCommand: null };
      await persistNow();
    },
    async start(): Promise<UpdateCheckState> {
      if (started) return state();
      started = true;
      const saved = await options.store.load().catch(() => null);
      if (saved) {
        persisted = {
          enabled: typeof saved.enabled === 'boolean' ? saved.enabled : true,
          autoInstall: typeof saved.autoInstall === 'boolean' ? saved.autoInstall : true,
          lastCheckedAt: typeof saved.lastCheckedAt === 'string' && Number.isFinite(Date.parse(saved.lastCheckedAt)) ? saved.lastCheckedAt : null,
          lastCheckFailed: saved.lastCheckFailed === true,
          latestVersion: typeof saved.latestVersion === 'string' && parseReleaseVersion(saved.latestVersion) ? saved.latestVersion : null,
          releaseUrl: isTrustedReleaseUrl(saved.releaseUrl) ? saved.releaseUrl : null,
          available: saved.available === true,
          ignoredVersion: typeof saved.ignoredVersion === 'string' && parseReleaseVersion(saved.ignoredVersion) ? saved.ignoredVersion : null,
          pendingInstallTarget: saved.pendingInstallTarget && typeof saved.pendingInstallTarget === 'object'
            && parseReleaseVersion(saved.pendingInstallTarget.version) && isTrustedReleaseUrl(saved.pendingInstallTarget.releaseUrl)
            ? { version: parseReleaseVersion(saved.pendingInstallTarget.version)!.join('.'), releaseUrl: saved.pendingInstallTarget.releaseUrl } : null,
          installedNotice: saved.installedNotice && typeof saved.installedNotice === 'object'
            && parseReleaseVersion(saved.installedNotice.version) && isTrustedReleaseUrl(saved.installedNotice.releaseUrl)
            ? { version: parseReleaseVersion(saved.installedNotice.version)!.join('.'), releaseUrl: saved.installedNotice.releaseUrl } : null,
          autoInstallFrom: typeof saved.autoInstallFrom === 'string' && parseReleaseVersion(saved.autoInstallFrom) ? saved.autoInstallFrom : null,
          lineCommand: parseLineNotice(saved.lineCommand),
          lastRunVersion: typeof saved.lastRunVersion === 'string' && parseReleaseVersion(saved.lastRunVersion) ? saved.lastRunVersion : null,
          adminNotice: typeof saved.adminNotice === 'string' && parseReleaseVersion(saved.adminNotice) ? saved.adminNotice : null,
        };
        if (!persisted.latestVersion) persisted.available = false;
      }
      if (persisted.pendingInstallTarget) {
        if (current && parseReleaseVersion(persisted.pendingInstallTarget.version)?.join('.') === current.join('.')) {
          persisted.installedNotice = persisted.pendingInstallTarget;
          // An automatic install is recorded once, at the first start of the new version.
          if (persisted.autoInstallFrom) emitAuto({ phase: 'installed', version: current.join('.'), fromVersion: persisted.autoInstallFrom });
        }
        persisted.pendingInstallTarget = null;
      }
      persisted.autoInstallFrom = null;
      const adminDecision = decideUpdateAdminNotice({ packaged: options.packaged === true, current, lastRunVersion: persisted.lastRunVersion });
      persisted.lastRunVersion = adminDecision.lastRunVersion;
      persisted.adminNotice = adminDecision.notify && current ? current.join('.')
        : options.packaged === true && current && persisted.adminNotice === current.join('.') ? persisted.adminNotice : null;
      // A command install that did not reach its target version leaves no "updated" notice.
      if (persisted.lineCommand && (!current || persisted.lineCommand.version !== current.join('.'))) persisted.lineCommand = null;
      if (!persisted.installedNotice && persisted.available && current && parseReleaseVersion(persisted.latestVersion)?.join('.') === current.join('.')
        && isTrustedReleaseUrl(persisted.releaseUrl)) {
        persisted.installedNotice = { version: current.join('.'), releaseUrl: persisted.releaseUrl! };
      }
      const latest = parseReleaseVersion(persisted.latestVersion);
      if (!latest || !current || !isNewerVersion(latest, current)) persisted.available = false;
      await save();
      scheduleFromLastCheck();
      publish();
      // A stored update that waits for its download does not wait for the next check.
      maybeAutoDownload();
      return state();
    },
    async setEnabled(enabled: boolean): Promise<UpdateCheckState> {
      if (persisted.enabled === enabled) return state();
      persisted = { ...persisted, enabled };
      if (enabled) schedule(UPDATE_CHECK_ENABLE_DELAY_MS);
      else { clearTimer(); persisted = { ...persisted, available: false, latestVersion: null, releaseUrl: null }; }
      await save();
      publish();
      return state();
    },
    async setAutoInstall(autoInstall: boolean): Promise<UpdateCheckState> {
      if (persisted.autoInstall === autoInstall) return state();
      persisted = { ...persisted, autoInstall };
      await save();
      publish();
      if (autoInstall) maybeAutoDownload();
      return state();
    },
    checkNow: check,
    openReleasePage,
    openInstalledDetails,
    async ignore(version: string): Promise<UpdateCheckState> {
      const parsed = parseReleaseVersion(version);
      if (!parsed) return state();
      persisted = { ...persisted, ignoredVersion: parsed.join('.') };
      await save();
      publish();
      return state();
    },
    /** 「更新」: download with electron-updater, run the normal shutdown, then hand over to the silent installer. Falls back to the release page. */
    async install(): Promise<UpdateCheckState> {
      // The automatic download is ready and waits for idle: install it now.
      if (installing && installStage === 'waiting') return installNow();
      if (installing || !state().available) return state();
      if (!canAutoInstall) { await openReleasePage(); return state(); }
      installing = true;
      download = { status: 'downloading', percent: 0 };
      publish();
      let target: AppUpdaterLike;
      let installerTarget: { readonly version: string; readonly releaseUrl: string };
      try {
        ({ target, installerTarget } = await resolveInstallTarget());
      } catch {
        installing = false;
        download = { status: 'idle', percent: 0 };
        publish();
        await openReleasePage();
        return state();
      }
      try {
        await target.downloadUpdate();
        download = { status: 'ready', percent: 100 };
        publish();
        persisted = { ...persisted, pendingInstallTarget: installerTarget };
        await persistNow();
        try {
          if (!options.prepareInstall || !(await options.prepareInstall())) throw new Error('shutdown failed');
        } catch (error) {
          persisted = { ...persisted, pendingInstallTarget: null };
          await persistNow();
          throw error;
        }
        target.quitAndInstall(true, true);
      } catch {
        installing = false;
        download = { status: 'error', percent: 0 };
        publish();
      }
      return state();
    },
    installOnExit,
    stop() { stopped = true; clearTimer(); clearIdleTimer(); },
  };
}
export type UpdateCheckService = ReturnType<typeof createUpdateCheckService>;
