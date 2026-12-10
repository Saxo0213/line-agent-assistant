import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, Notification, protocol, screen, session, shell, Tray, utilityProcess } from 'electron';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { access, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createIpcAdapter, createReadAdapter } from './ipc.js';
import { createDisconnectedFacade } from './service-facade.js';
import type { DesktopServiceFacade } from './service-facade.js';
import { createForwardNotifier } from './services/forward-notifier.js';
import { INTERNAL_MCP_NON_CHAT_SLOTS, MAX_INTERNAL_MCP_CAPABILITIES } from './services/internal-mcp-capabilities.js';
import { createConnectedFacade, type OfficialSnapshotImporter } from './connected-facade.js';
import { createUtilityWorkerGateway, MAX_UTILITY_WORKERS } from './utility-worker-gateway.js';
import { createReconnectSequence } from './services/reconnect-sequence.js';
import { createDesktopLifecycle, parseDesktopCommand, routeSecondInstance, runSessionEndSteps, shutdownServices, type DesktopLifecycleFailure } from './desktop-lifecycle.js';
import { createElectronPreviewPresenter } from './electron-preview-presenter.js';
import { createDomainEventPublisher } from './domain-event-publisher.js';
import { APP_USER_MODEL_ID, resolveDefaultAppIcon } from './app-icon.js';
import { createFileTypeIconResolver } from './file-type-icon.js';
import { createMainWindowOptions } from './main-window-options.js';
import { createWindowGeometryPersistence, readWindowGeometry } from './window-geometry.js';
import { isAllowedNavigation, rendererContentSecurityPolicy } from './security.js';
import { agentBridgeEnabled, isPackagedHeadlessSmoke, registerMainWindowReadyDisplay } from './startup-mode.js';
import { resolveClaudeToolHook, resolveCodexPermissionHook, resolveDatabaseMigrations, resolveJobHost, resolveSkillsDirectory, resolveWorkerEntry } from './resources.js';
import { BootstrapSettings, bootstrapFromEnvironment } from './services/bootstrap-settings.js';
import { DpapiUserSecretBackend, SecretStore } from './services/secret-store.js';
import { OfficialThumbKeyService } from './services/local-cache/official-thumb-key-service.js';
import { ChromeLtsmService } from './services/chrome-ltsm-service.js';
import { createOperationalAuditRuntime } from './services/operational-audit-runtime.js';
import { createOperationalAudit, type OperationalAudit } from './services/operational-audit.js';
import { OperationalAuditFallback } from './services/operational-audit-fallback.js';
import { diagnosticFailure, IpcEventSchema, safeErrorCode, type SafeDiagnostic } from '@line-agent/contracts';
import { externalMonitorBootstrapReason, type ExternalMonitorFailureDetail } from './services/external-monitor-diagnostics.js';
import { DatabaseSetupService } from './services/database-setup.js';
import { createAttachmentRootChange } from './services/attachment-root-change.js';
import { WorkspaceAuthority } from './services/workspace-authority.js';
import { createSetupAdapter, createSetupCutover, type EmbeddedSetupPort } from './setup-ipc.js';
import { createFirstRunSetupSession, decideFirstRunSetup, isFirstRunSetupMode } from './first-run-setup.js';
import { SETUP_PROGRESS_CHANNEL } from '../setup-protocol.js';
import { EmbeddedPostgresProvisioner } from './services/embedded-postgres/provisioner.js';
import { EmbeddedPostgresServer } from './services/embedded-postgres/server.js';
import { persistMovedEmbeddedPort } from './services/embedded-postgres/port-move.js';
import { createNodeProvisionerDeps, createServerDeps, createSidReader, resolveCurrentEmbeddedRoot } from './services/embedded-postgres/node-deps.js';
import { embeddedPaths } from './services/embedded-postgres/pin.js';
import { runProcess } from './services/embedded-postgres/process.js';
import { changeEmbeddedPassword, connectWithPasswordRecovery, passwordFromDatabaseUrl, resetAdminPasswordViaLocalSocket, setRolePassword } from './services/embedded-postgres/password.js';
import { AgentCliBridge, NodeProcessRunner, agyCwdRoot, cleanupAgyConversations, cleanupAgyCwds } from '@line-agent/agent-bridge';
import { prepareAgentUpgradeNotice } from './services/agent-upgrade-notice.js';
import { AccountRepository, AgentRepository, MessageRepository, SettingsRepository, createPool, migrate } from '@line-agent/database';
import { StartupCleanup } from './startup-cleanup.js';
import { startTrafficLog } from '../../../../packages/line-worker/src/traffic-log.js';
import { startTrafficLogRetention } from '../../../../packages/line-worker/src/traffic-log-retention.js';
import { createJsOfficialSnapshotImporter } from './services/js-external-reader/runtime-importer.js';
import { OfficialBuildTrustService } from './services/official-build-trust.js';
import { mainExternalSourceProbeAdmission } from './services/external-source-probe-admission.js';
import { CHROME_EXTENSION_STORE_URL, parseLineMediaUrl } from '@line-agent/contracts';
import { createLocaleSettings, getEffectiveLocale, setEffectiveLocaleReader } from './locale-settings.js';
import { installEditContextMenu } from './edit-context-menu.js';
import { nativeDesktopText } from '../desktop-system-copy.js';
import { createLocaleIpcAdapter } from './locale-ipc.js';
import { createRestartNoticeStore } from './services/restart-notice-store.js';
import { createFileUpdateCheckStore, createUpdateCheckService, type AutoInstallEvent, type UpdateCheckService } from './services/update-check-service.js';
import { loadAppUpdater } from './services/app-updater.js';
import { createUpdateCheckIpcAdapter } from './update-check-ipc.js';
import { UPDATE_CHECK_CHANNEL, UPDATE_CHECK_STATE_CHANNEL } from '../update-check-protocol.js';
import { createAutoStartService, createFileAutoStartStore, type AutoStartService } from './services/auto-start-service.js';
import { createAutoStartIpcAdapter } from './auto-start-ipc.js';
import { AUTO_START_CHANNEL } from '../auto-start-protocol.js';
import { ENVIRONMENT_CHECK_CHANGED_CHANNEL, ENVIRONMENT_CHECK_CHANNEL } from '../environment-check-protocol.js';
import { createEnvironmentCheckIpcAdapter } from './environment-check-ipc.js';
import { EnvironmentCheckService, probeDesktopLine } from './services/environment-check.js';
import { refreshProcessPath } from './services/fresh-path.js';
import { locateChrome } from './services/official-download-bridge/chrome-locator.js';
import { BridgeError } from './services/official-download-bridge/errors.js';
import { discoverLtsmAssets } from '@line-agent/line-chrome';

if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);

const privilegedScheme = {
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    stream: true,
    bypassCSP: false,
    allowServiceWorkers: false,
    allowExtensions: false,
  },
};
protocol.registerSchemesAsPrivileged([{ scheme: 'line-preview', ...privilegedScheme }, { scheme: 'line-media', ...privilegedScheme }]);

const appDir = path.dirname(fileURLToPath(import.meta.url));
const rendererFile = path.join(appDir, 'renderer', 'index.html');
const preloadFile = path.join(appDir, 'preload.cjs');
const appIconFile = resolveDefaultAppIcon(appDir);
const rendererUrl = process.env.VITE_DEV_SERVER_URL && !app.isPackaged ? process.env.VITE_DEV_SERVER_URL : pathToFileURL(rendererFile).href;
const headlessPackagedSmoke = isPackagedHeadlessSmoke(app.isPackaged, process.env);
const runtimeInventoryMode = process.env.LINEJS_RUNTIME_INVENTORY_MODE === '1';
if (runtimeInventoryMode && process.env.LOCALAPPDATA) app.setPath('userData', path.join(process.env.LOCALAPPDATA, 'runtime-inventory-userdata'));
const csp = rendererContentSecurityPolicy(app.isPackaged, rendererUrl);

const workerEntry = resolveWorkerEntry(app.isPackaged, appDir, process.resourcesPath);
const migrationDirectory = resolveDatabaseMigrations(app.isPackaged, appDir, process.resourcesPath);
const jobHostFile = resolveJobHost(app.isPackaged, appDir, process.resourcesPath);
const codexPermissionHookFile = resolveCodexPermissionHook(app.isPackaged, appDir, process.resourcesPath);
const claudeToolHookFile = resolveClaudeToolHook(app.isPackaged, appDir, process.resourcesPath);
let service: DesktopServiceFacade = createDisconnectedFacade();
let connectedService: DesktopServiceFacade | undefined;
let operationalAudit: OperationalAudit | undefined;
let earlyAudit: OperationalAudit | undefined;
function auditSink(): OperationalAudit {
  if (operationalAudit) return operationalAudit;
  if (!earlyAudit) {
    const fallback = new OperationalAuditFallback(path.join(new BootstrapSettings().root, 'logs', 'operational'));
    earlyAudit = createOperationalAudit({ append: (event) => fallback.append(event), appendFallback: (event) => fallback.append(event),
      logSinkState: (state, errorCode, droppedCount) => console.warn(JSON.stringify({ event: 'early_audit_sink', state, errorCode, droppedCount })) });
  }
  return earlyAudit;
}
function reportRuntimeFailure(diagnostic: SafeDiagnostic, identity?: import('@line-agent/contracts').DiagnosticIdentity): void {
  auditSink().failure(diagnostic, identity);
}
async function persistLifecycleFailure(failure: DesktopLifecycleFailure): Promise<void> {
  const diagnostic: SafeDiagnostic = failure === 'shutdown_timeout'
    ? { operation: 'shutdown', stage: 'shutdown', category: 'timeout', recovery: 'retry' }
    : { operation: 'shutdown', stage: 'shutdown', category: 'unknown', recovery: 'retry' };
  reportRuntimeFailure(diagnostic);
  await (operationalAudit ?? earlyAudit)?.flush();
}
/**
 * Automatic update steps go to the system records as `app_auto_update`. The diagnostic detail holds only
 * phase, from version, to version and, for a failure, the real error code. A failed download keeps its runtime_error record.
 * Every step also reaches the console, so a step at exit time stays visible when the audit sink is already closed.
 */
function reportAutoInstallEvent(event: AutoInstallEvent): void {
  const safeVersion = (value: string | null | undefined) => value && /^[0-9.]{1,32}$/.test(value) ? value : 'unknown';
  const toVersion = safeVersion(event.version);
  const fromVersion = event.phase === 'installed' ? safeVersion(event.fromVersion) : safeVersion(app.getVersion());
  console.info(`[auto-update] ${event.phase} from=${fromVersion} to=${toVersion}${event.viaExit ? ' via=exit' : ''}${event.manual ? ' via=manual' : ''}`);
  if (event.phase === 'download_started') return;
  const code = safeErrorCode(event.error);
  try {
    if (event.phase === 'download_failed') {
      reportRuntimeFailure({ ...diagnosticFailure('unknown', 'download', event.error), detail: `auto_update_download_failed${code ? `:code:${code}` : ''}` });
      return;
    }
    const failed = event.phase === 'install_failed' || event.phase === 'install_given_up';
    const detail = `phase:${event.phase}:from:${fromVersion}:to:${toVersion}${failed && code ? `:code:${code}` : ''}${event.viaExit ? ':via:exit' : ''}${event.manual ? ':via:manual' : ''}`;
    const diagnostic: SafeDiagnostic = { operation: 'unknown', stage: 'prepare', category: 'unknown', recovery: 'none', detail, ...(failed ? { outcome: 'failed' as const } : {}) };
    auditSink().outcome('app_auto_update', failed ? 'failed' : 'succeeded', { initiator: 'system', diagnostic });
  } catch (error) { console.warn(`[auto-update] audit unavailable ${safeErrorCode(error) ?? 'UNKNOWN'}`); }
}
let lineMediaProtocolRegistered = false;
const setupCutover = createSetupCutover({
  isConnected: () => connectedService !== undefined,
  fence: () => { service = createDisconnectedFacade('Database configuration in progress. Restart after saving setup.'); },
  shutdown: async () => { await connectedService!.shutdown(); connectedService = undefined; },
});

// One owner of the app-managed PostgreSQL postmaster (null for external databases).
let embeddedServer: EmbeddedPostgresServer | undefined;
const embeddedLog = (_message: string) => reportRuntimeFailure(diagnosticFailure('database', 'execute'));
/** Stops the embedded server after services have shut down; bounded at 45 s by the server itself. */
async function stopEmbeddedServer(): Promise<void> {
  const server = embeddedServer;
  if (!server) return;
  await server.stop();
  embeddedServer = undefined;
}
/** Synchronous fast stop for the Windows session end; Windows can kill the process once the handler returns. */
function stopEmbeddedServerForSessionEnd(): void {
  const server = embeddedServer;
  if (!server) return;
  if (server.stopForSessionEnd() && embeddedServer === server) embeddedServer = undefined;
}

let window: BrowserWindow | null = null;
let localeSettings: ReturnType<typeof createLocaleSettings> | undefined;
let updateCheck: UpdateCheckService | undefined;
let environmentCheck: EnvironmentCheckService | undefined;
let autoStart: AutoStartService | undefined;
/** Start at Windows login. The setting lives in userData/auto-start.json; no saved value means on. */
function getAutoStart(): AutoStartService {
  autoStart ??= createAutoStartService({ store: createFileAutoStartStore(path.join(app.getPath('userData'), 'auto-start.json')),
    setLoginItemSettings: (settings) => app.setLoginItemSettings(settings), execPath: process.execPath, appPath: app.getAppPath(), packaged: app.isPackaged });
  return autoStart;
}
// Set by initializeServices. The environment check reports `unknown` for these items until they exist.
let environmentBridge: AgentCliBridge | undefined;
let environmentLtsm: ChromeLtsmService | undefined;
async function initializeLocaleSettings(): Promise<void> {
  localeSettings = createLocaleSettings({ filePath: path.join(app.getPath('userData'), 'app-settings.json'), preferredLanguages: app.getPreferredSystemLanguages() });
  setEffectiveLocaleReader(() => localeSettings?.snapshot().effectiveLocale ?? 'en');
  await localeSettings.load();
}
let windowGeometryPersistence: ReturnType<typeof createWindowGeometryPersistence> | undefined;
let tray: Tray | null = null;
let relaunchScheduled = false;
/** Set at the start of the lifecycle exit adapter. The process is then leaving, even if app.exit(0) returns to its caller. */
let exitStarted = false;
/** False until startup ends. A lifecycle request in the `starting` state returns at once and runs later (`markRunning`). */
let lifecycleRunning = false;
let markLifecycleRunning!: () => void;
/** Resolves when startup ends. A restart request before that waits for it. */
const lifecycleRunningReady = new Promise<void>((resolve) => { markLifecycleRunning = resolve; });
// No connected service means no Agent job and no LINE send exist, so the app counts as idle. The update service and `--when-idle` commands share it.
const isAppIdle = async () => connectedService?.isIdle ? connectedService.isIdle() : { idle: true, reason: null };
const lifecycle = createDesktopLifecycle({ starting: true,
  isIdle: isAppIdle,
  reportWaiting: (reason) => console.info(`[desktop-lifecycle] waiting-idle reason=${reason}`),
  hide: () => window?.hide(),
  closeServices: () => shutdownServices([
    () => (connectedService ?? service).shutdown(),
    stopEmbeddedServer,
  ]),
  relaunch: () => { app.relaunch({ execPath: process.execPath, args: process.argv.slice(1).filter((argument) => argument !== '--quit' && argument !== '--restart' && argument !== '--when-idle') }); relaunchScheduled = true; },
  reportEvent: (event, command) => console.info(`[desktop-lifecycle] ${event.replaceAll('-', '_')} command=${command}`),
  reportFailure: persistLifecycleFailure,
  // Services have already drained. Do not route this through app.quit(): Electron's
  // window close/unload path can be vetoed or kept alive by a renderer. The
  // relauncher waits for this process to exit before starting the replacement.
  // A restart relaunches the old app, so the automatic install must not start then.
  exit: () => { exitStarted = true; if (!relaunchScheduled) updateCheck?.installOnExit(); updateCheck?.stop(); windowGeometryPersistence?.flush(); tray?.destroy(); fileTypeIcons.disable(); app.exit(0); },
});
const fileTypeIcons = createFileTypeIconResolver({ platform: process.platform, tempDirectory: app.getPath('temp'),
  getFileIcon: (filePath, options) => app.getFileIcon(filePath, options) });
app.once('will-quit', () => fileTypeIcons.disable());

async function initializeServices(): Promise<void> {
  const bootstrapSettings = new BootstrapSettings();
  let bootstrap = await bootstrapSettings.load();
  if (!bootstrap) { bootstrap = bootstrapFromEnvironment(process.env); if (bootstrap) await bootstrapSettings.save(bootstrap); }
  if (!bootstrap) return;
  const attachmentRoot = bootstrap.attachmentRoot;
  const startupCleanup = new StartupCleanup();
  try {
  if (bootstrap.embedded && !embeddedServer) {
    // Start the app-managed server before the first pool connects.
    const paths = embeddedPaths(await resolveCurrentEmbeddedRoot(), bootstrap.embedded.version);
    const server = new EmbeddedPostgresServer({ binDirectory: paths.bin, dataDirectory: paths.data, logFile: paths.log, port: bootstrap.embedded.port },
      createServerDeps(process.env, embeddedLog));
    await server.start({ fallbackPorts: true });
    embeddedServer = server;
    startupCleanup.add(() => stopEmbeddedServer());
    // A stored port held by another process moves the server to a free one; persist it before the pool connects.
    bootstrap = await persistMovedEmbeddedPort(bootstrap, server, (next) => bootstrapSettings.save(next), (message) => console.info(`[embedded-postgres] ${message}`));
  }
  let databaseUrl = bootstrap.databaseUrl;
  let embeddedConfiguration = bootstrap.embedded;
  const pool = embeddedConfiguration ? await connectWithPasswordRecovery({
    connect: async () => {
      const candidate = createPool(databaseUrl);
      try { await candidate.query('SELECT 1'); return candidate; }
      catch (error) { await candidate.end().catch(() => undefined); throw error; }
    },
    // Once per start: a crash between ALTER ROLE and the bootstrap save leaves bootstrap.json as the authority.
    recover: async () => {
      embeddedLog('pg_password_recovery');
      await stopEmbeddedServer();
      const recoveryConfiguration = embeddedConfiguration!;
      const paths = embeddedPaths(await resolveCurrentEmbeddedRoot(), recoveryConfiguration.version);
      // The effective port: the one the server actually started on and persisted.
      await resetAdminPasswordViaLocalSocket({ run: runProcess, fs: fsPromises, binDirectory: paths.bin, dataDirectory: paths.data, logFile: paths.log,
        port: recoveryConfiguration.port, env: process.env, password: passwordFromDatabaseUrl(databaseUrl),
        scratchParent: process.env.ProgramData ?? process.env.PROGRAMDATA ?? '', sid: await createSidReader(process.env)(), randomBytes });
      const server = new EmbeddedPostgresServer({ binDirectory: paths.bin, dataDirectory: paths.data, logFile: paths.log, port: recoveryConfiguration.port },
        createServerDeps(process.env, embeddedLog));
      await server.start({ fallbackPorts: true });
      embeddedServer = server;
      bootstrap = await persistMovedEmbeddedPort(bootstrap!, server, (next) => bootstrapSettings.save(next), (message) => console.info(`[embedded-postgres] ${message}`));
      databaseUrl = bootstrap.databaseUrl;
      embeddedConfiguration = bootstrap.embedded;
    },
  }) : createPool(databaseUrl);
  startupCleanup.add(() => pool.end());
  await migrate(pool, migrationDirectory);
  const audit = createOperationalAuditRuntime(pool, path.join(bootstrapSettings.root, 'logs', 'operational'));
  await earlyAudit?.flush();
  operationalAudit = audit;
  startupCleanup.add(() => audit.flush());
  const settings = new SettingsRepository(pool);
  const environmentWorkspace = process.env.LINE_AGENT_WORKSPACE;
  const defaultWorkspace = environmentWorkspace && path.isAbsolute(environmentWorkspace) ? environmentWorkspace : app.getPath('documents');
  const workspaceAuthority = await WorkspaceAuthority.load(settings, defaultWorkspace);
  const agents = new AgentRepository(pool);
  const messages = new MessageRepository(pool);
  const secretStore = new SecretStore(bootstrapSettings.root);
  // CHROMEOS ltsm assets. The verified copies are in userData. A CHROMEOS worker gets only this store root.
  const chromeLtsm = new ChromeLtsmService({ userDataDir: app.getPath('userData') });
  environmentLtsm = chromeLtsm;
  let officialSnapshotImporter: OfficialSnapshotImporter | undefined;
  let officialSnapshotImporterFailure: ExternalMonitorFailureDetail | undefined;
  // One persisted trust document (app_settings.official_line_build_trust); no timer or watcher.
  const officialBuildTrust = new OfficialBuildTrustService({
    read: async () => {
      try { return await settings.getOfficialBuildTrust(); }
      catch (error) { audit.failure(diagnosticFailure('native_reader', 'read', error)); throw error; }
    },
    write: async (state) => {
      try { await settings.setOfficialBuildTrust(state); }
      catch (error) { audit.failure(diagnosticFailure('native_reader', 'persist', error)); throw error; }
    },
  });
  // The thumbnail key of the official LINE account. DPAPI seals it. A new LINE build makes it invalid.
  const officialThumbKeys = new OfficialThumbKeyService({
    settings, secret: new DpapiUserSecretBackend(),
    currentBuildVersion: async () => (await officialBuildTrust.state()).lastObserved?.version ?? null,
  });
  const createOfficialSnapshotImporter = () => createJsOfficialSnapshotImporter({ packaged: app.isPackaged,
    appPath: app.getAppPath(), resourcesPath: process.resourcesPath, localAppData: process.env.LOCALAPPDATA,
    admission: mainExternalSourceProbeAdmission, buildTrust: officialBuildTrust });
  try {
    officialSnapshotImporter = await createOfficialSnapshotImporter();
  } catch (error) {
    // The audit detail keeps the real reader or Node code. Without a known code it keeps the Node/SQL code of the error.
    officialSnapshotImporterFailure = externalMonitorBootstrapReason(error);
    const failure = diagnosticFailure('native_reader', 'bootstrap', error);
    reportRuntimeFailure(officialSnapshotImporterFailure ? { ...failure, detail: `reader:${officialSnapshotImporterFailure}` } : failure);
  }
  await refreshProcessPath().catch(() => undefined);
  const segmentResume: NonNullable<Parameters<typeof createConnectedFacade>[0]['segmentResume']> = {};
  // AGY data folder and the app-private folders that an AGY file tool never reaches (secrets, logs, the bootstrap file, CLI account homes,
  // spawn arguments, the embedded PostgreSQL folder).
  const agyHomeDirectory = path.join(app.getPath('userData'), 'agy');
  // The same set as the project folder protected paths, plus the secrets, the logs, the bootstrap file, the embedded PostgreSQL folder and the
  // LTSM profile. The path rule of AGY lets the most specific match win: the job workspace (<bootstrap root>\data\agent-workspace) is inside
  // the protected bootstrap root and stays allowed, while the secrets and PostgreSQL folders stay refused.
  const agyProtectedDirectories = [
    app.getPath('userData'), app.getAppPath(), path.dirname(process.execPath), process.resourcesPath,
    ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'LineAgentAssistant'), path.join(process.env.LOCALAPPDATA, 'LINEJS')] : []),
    bootstrapSettings.root, path.join(bootstrapSettings.root, 'secrets'), path.join(bootstrapSettings.root, 'logs'), path.join(bootstrapSettings.root, 'bootstrap.json'),
    path.join(app.getPath('userData'), 'llm-accounts'), path.join(app.getPath('userData'), 'agent'), path.join(app.getPath('userData'), 'line-chrome', 'ltsm'),
    ...(bootstrap.embedded ? [embeddedPaths(await resolveCurrentEmbeddedRoot(), bootstrap.embedded.version).postgres] : []),
  ].filter((entry): entry is string => typeof entry === 'string' && entry !== '');
  const bridge = new AgentCliBridge({ agyHomeDirectory, agyProtectedDirectories, enabled: agentBridgeEnabled(process.env), resolveWorkspaceRoots: async () => [await workspaceAuthority.current()], runner: new NodeProcessRunner({ hostFile: jobHostFile }),
    // A segment job resumes its own thread (known in memory only); every other resume is checked against the stored sessions.
    validateResumeSession: async (request) => (await segmentResume.check?.(request)) ?? agents.validateResumeSession(request),
    spillDirectory: path.join(app.getPath('userData'), 'agent', 'spawn-args'),
    accountsDirectory: path.join(app.getPath('userData'), 'llm-accounts'),
    // The hook of Codex member jobs runs as plain Node through the app executable (ELECTRON_RUN_AS_NODE=1).
    codexPermissionHook: { runtime: process.execPath, script: codexPermissionHookFile, runtimeIsElectron: true },
    // The hook of Claude LINE jobs. A missing script file means the jobs run without the hook.
    ...(existsSync(claudeToolHookFile) ? { claudeToolHook: { runtime: process.execPath, script: claudeToolHookFile, runtimeIsElectron: true } } : {}),
    // Chat residents only: a resident schedule has a pinned process that the limit does not count.
    maxResidents: MAX_INTERNAL_MCP_CAPABILITIES - INTERNAL_MCP_NON_CHAT_SLOTS });
  environmentBridge = bridge;
  startupCleanup.add(() => bridge.shutdown());
  // Old AGY conversation data holds the job token string, so it goes after 7 days. A failure is logged and never blocks the start.
  void cleanupAgyConversations(agyHomeDirectory).catch((error: unknown) => {
    console.warn(`[agy] conversation cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  // The empty AGY run folders (<userData>/agy-cwd) of a closed app are leftovers. No AGY process of this app runs yet, so all older ones go.
  await cleanupAgyCwds(agyCwdRoot(agyHomeDirectory)).catch((error: unknown) => {
    console.warn(`[agy] run folder cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  // Local log of the HTTP requests to LINE hosts. It only observes; a failure inside it never reaches a request.
  const trafficLogDir = path.join(app.getPath('userData'), 'logs', 'line-traffic');
  try {
    const trafficLog = startTrafficLog({ directory: trafficLogDir, processKind: 'main', transport: null });
    startupCleanup.add(() => trafficLog.stop());
    startupCleanup.add(startTrafficLogRetention(trafficLogDir));
  } catch { /* The traffic log is optional. */ }
  // One reconnect sequence per account: the gateway restart policy and the facade (restore, watchdog) share it.
  const reconnectSequence = createReconnectSequence();
  const workers = createUtilityWorkerGateway({
    restartPolicy: { nextTry: (accountId) => reconnectSequence.nextTry(accountId) },
    trafficLogDir,
    onDiagnostic: (diagnostic, accountId) => audit.failure(diagnostic, { ...(accountId ? { accountId } : {}) }),
    onIngestLatency: (report) => audit.observed(report.kind === 'main' ? 'line_ingest_slow_main' : 'line_ingest_slow_upstream',
      { initiator: 'worker', accountId: report.accountId, workerInstanceId: report.workerInstanceId, latency: report.latency }),
    spawn(binding) {
      const child = utilityProcess.fork(workerEntry, [], {
        env: { SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR, TEMP: process.env.TEMP, TMP: process.env.TMP,
          PATH: process.env.PATH, USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA,
          LINE_WORKER_ATTACHMENT_ROOT: attachmentRoot }, serviceName: `line-worker-${binding.accountId}`,
      });
      return child;
    },
    durableCursor: (accountId, signal) => messages.getLiveCursor(accountId, signal),
    chromeLtsmDir: chromeLtsm.rootDir,
    legyEncrypted: () => settings.getLineLegyEncrypted(),
    // Community receive is for an Agent account with a SYSTEM_LOGIN source only. The worker reads it at start.
    squareReceive: async (accountId) => {
      if (!await settings.getLineSquareReceive()) return false;
      const capability = await new AccountRepository(pool).resolveCapabilities(accountId);
      return capability?.productRole === 'AGENT' && capability.connectionMode === 'SYSTEM_LOGIN';
    },
    squareCursor: async (accountId) => (await messages.readSquareCursor(accountId))?.syncToken ?? null,
  });
  startupCleanup.add(() => workers.shutdown());
  const previewPresenter = createElectronPreviewPresenter({
    reportError: (error) => audit.failure(diagnosticFailure('attachment', 'publish', error)),
    createSession: (partition) => session.fromPartition(partition, { cache: false }),
    createWindow: (options) => new BrowserWindow(options),
  });
  const publish = createDomainEventPublisher((channel, event) => window?.webContents.send(channel, event));
  // After a version change, the first resumed job of each older session gets a one-time notice. The state is read before any Agent job can start.
  const agentUpgradeNotice = await prepareAgentUpgradeNotice({ file: path.join(app.getPath('userData'), 'agent', 'upgrade-notice.json'),
    version: app.getVersion(), listSessionIds: () => agents.listExternalSessionIds(),
    onError: (error) => audit.failure(diagnosticFailure('agent', 'persist', error)) });
  // The "restarted" reply that the LINE `/restart` command owes. It is read before the facade exists, so the first ready event sees it.
  const restartNotices = createRestartNoticeStore(path.join(app.getPath('userData'), 'restart-notice.json'));
  await restartNotices.load();
  const connected = await createConnectedFacade({ pool, workers, reconnectSequence, agent: bridge, segmentResume, workspaceAuthority, attachmentRoot: bootstrap.attachmentRoot, agentUpgradeNotice,
    // delete_files moves files to the Windows Recycle Bin; it never unlinks.
    trashItem: (target) => shell.trashItem(target),
    // The authorization page of an MCP OAuth login opens in the system browser.
    openExternal: (url) => shell.openExternal(url),
    accountsDirectory: path.join(app.getPath('userData'), 'llm-accounts'),
    // A click on a message-rule notification shows and focuses the main window, then asks the renderer to open the chat.
    forwardNotify: createForwardNotifier({ Notification, onError: (error) => audit.failure(diagnosticFailure('agent', 'execute', error)),
      focusWindow: (notice) => {
        if (!window) return;
        if (window.isMinimized()) window.restore();
        window.show(); window.focus();
        const event = IpcEventSchema.safeParse({ type: 'openConversation', accountId: notice.accountId, chatType: notice.chatType, chatId: notice.chatId });
        if (event.success) publish(event.data);
      } }),
    attachmentBrokerHelperPath: path.join(path.dirname(workerEntry), 'native', 'AttachmentBroker.exe'),
    freeModeJudgeDirectory: path.join(app.getPath('userData'), 'free-mode-judge'),
    attachmentClassifierDirectory: path.join(app.getPath('userData'), 'attachment-classifier'),
    chatResourceDiagnosticsDirectory: app.getPath('userData'),
    projectFolderProtectedPaths: [app.getPath('userData'), app.getAppPath(), path.dirname(process.execPath), process.resourcesPath,
      ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'LineAgentAssistant'), path.join(process.env.LOCALAPPDATA, 'LINEJS')] : [])]
      .filter((entry): entry is string => typeof entry === 'string' && entry !== ''),
    locale: getEffectiveLocale(), appVersion: app.getVersion(), appPackaged: app.isPackaged,
    // The update service is created later by createWindow; each call reads it then. Without it the LINE `/更新` command answers "development build".
    updateControl: {
      run: async (origin, report) => {
        if (updateCheck) await updateCheck.runCommand(origin, report);
        else await report({ kind: 'dev' });
      },
      pendingNotice: () => updateCheck?.pendingLineNotice() ?? null,
      clearNotice: async () => { await updateCheck?.clearLineNotice(); },
      pendingAdminNotice: () => updateCheck?.pendingAdminNotice() ?? null,
      clearAdminNotice: async () => { await updateCheck?.clearAdminNotice(); },
    },
    // The LINE `/restart` command restarts through the same lifecycle as `npm run desktop:restart --when-idle`.
    restartControl: {
      isIdle: async () => (await isAppIdle()).idle,
      // Resolving means "no restart happened". When the process is leaving, the promise never settles, so the command keeps its notice.
      request: async () => {
        if (!lifecycleRunning) await lifecycleRunningReady;
        await lifecycle.request('restart', { whenIdle: true });
        if (relaunchScheduled || exitStarted) await new Promise<never>(() => undefined);
      },
      pendingNotice: () => restartNotices.pending(),
      saveNotice: (notice) => restartNotices.save(notice),
      clearNotice: () => restartNotices.clear(),
      discardNotice: () => restartNotices.discard(),
    },
    mcpLocalClientAppPath: app.getAppPath(), mcpLocalClientPackaged: app.isPackaged,
    previewCacheRoot: path.join(app.getPath('userData'), 'cache', 'line-image-previews'),
    mediaCacheRoot: path.join(app.getPath('userData'), 'avatar-cache'),
    downloadBridgeRoot: path.join(app.getPath('userData'), 'official-download-bridge'),
    openAttachmentPath: (file) => shell.openPath(file), openFolderPath: (folder) => shell.openPath(folder),
    chooseProjectFolder: async () => {
      const result = await dialog.showOpenDialog(window!, { title: nativeDesktopText(getEffectiveLocale(), 'projectFolder'), properties: ['openDirectory'] });
      return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]!;
    },
    secretStore, audit, previewPresenter,
    // A tool that the user installs after the app starts is on the registry PATH only. Status checks of the Agent CLIs refresh PATH first.
    refreshProcessEnvironment: async () => { await refreshProcessPath(); },
    chromeLogin: {
      ltsm: chromeLtsm,
      chooseFolder: async () => {
        const result = await dialog.showOpenDialog(window!, { title: nativeDesktopText(getEffectiveLocale(), 'chromeLtsmFolder'), properties: ['openDirectory'] });
        return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]!;
      },
      // This path opens only the Web Store page of the LINE extension.
      openStore: async (url) => { if (url !== CHROME_EXTENSION_STORE_URL) throw new Error('Unsupported URL'); await shell.openExternal(url); },
    },
    closePoolOnShutdown: true, runMigrations: false, contentReprojection: true, officialBuildTrust, officialThumbKeys,
    skillsDirectory: resolveSkillsDirectory(app.isPackaged, appDir, process.resourcesPath),
    userSkillsDirectory: path.join(app.getPath('userData'), 'skills'),
    memoryEmbedder: { packaged: app.isPackaged, modelsDirectory: path.join(app.getPath('userData'), 'models') },
    ...(officialSnapshotImporter ? { officialSnapshotImporter } : {}),
    ...(officialSnapshotImporter && process.env.LOCALAPPDATA
      ? { externalImportProgressPath: path.join(process.env.LOCALAPPDATA, 'LINEJS', 'js-external-imports', 'first-import-progress.json') } : {}),
    ...(officialSnapshotImporterFailure ? { officialSnapshotImporterFailure } : {}),
    createOfficialSnapshotImporter,
    externalMonitorDiagnosticPath: path.join(app.getPath('userData'), 'external-monitor-failure.json'),
    publish,
    beforeMcpListen: async () => {
      if (!lineMediaProtocolRegistered) {
        await session.defaultSession.protocol.handle('line-media', async (request) => {
          try {
            const target = parseLineMediaUrl(request.url);
            if (!target) return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
            return await (connectedService ?? service).handleLineMedia?.(target, request.signal)
              ?? new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
          } catch {
            return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
          }
        });
        lineMediaProtocolRegistered = true;
      }
    } });
  service = connected;
  connectedService = connected;
  startupCleanup.commit();
  } catch (error) {
    reportRuntimeFailure(diagnosticFailure('startup', 'bootstrap', error));
    await startupCleanup.unwind(error);
    throw error;
  }
}

function installSecurity() {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (details.url !== rendererUrl) { callback({ responseHeaders: details.responseHeaders ?? {} }); return; }
    callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [csp] } });
  });
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() === 'window') installEditContextMenu(contents);
    contents.on('will-navigate', (event, target) => { if (!isAllowedNavigation(target, rendererUrl)) event.preventDefault(); });
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-attach-webview', (event) => event.preventDefault());
  });
}

async function createWindow(setupOnly = false) {
  const windowOptions = createMainWindowOptions(appIconFile, preloadFile);
  const geometryFile = path.join(app.getPath('userData'), 'main-window-geometry.json');
  const workAreas = () => screen.getAllDisplays().map((display) => display.workArea);
  const savedGeometry = setupOnly ? undefined : readWindowGeometry({ filePath: geometryFile,
    defaultBounds: { x: 0, y: 0, width: windowOptions.width!, height: windowOptions.height! },
    minWidth: windowOptions.minWidth!, minHeight: windowOptions.minHeight!, workAreas: workAreas() });
  const restoredOptions = savedGeometry?.restored ? {
    x: savedGeometry.bounds.x, y: savedGeometry.bounds.y,
    width: savedGeometry.bounds.width, height: savedGeometry.bounds.height,
  } : {};
  window = new BrowserWindow(setupOnly
    ? { ...windowOptions, width: 520, height: 360, minWidth: 520, minHeight: 360, resizable: false, maximizable: false }
    : { ...windowOptions, ...restoredOptions });
  if (!setupOnly && savedGeometry) {
    windowGeometryPersistence?.dispose();
    windowGeometryPersistence = createWindowGeometryPersistence({
      window,
      filePath: geometryFile,
      initial: { bounds: window.getNormalBounds(), maximized: window.isMaximized(), restored: true },
      workAreas,
    });
  }
  const view = window.webContents;
  const request = createIpcAdapter({ webContentsId: view.id, rendererUrl, resolveService: () => service,
    onDiagnostic: reportRuntimeFailure,
    resolveFileTypeIcon: (extension) => fileTypeIcons.resolve(extension),
    openExternalUrl: (url) => shell.openExternal(url) });
  const read = createReadAdapter({ webContentsId: view.id, rendererUrl, resolveService: () => service, onDiagnostic: reportRuntimeFailure });
  const bootstrapSettings = new BootstrapSettings();
  const defaultDataRoot = path.join(bootstrapSettings.root, 'data');
  const setup = new DatabaseSetupService({ createPool,
    migrate: async (pool, directory) => migrate(pool as ReturnType<typeof createPool>, directory),
    save: (configuration) => bootstrapSettings.save(configuration),
    load: () => bootstrapSettings.load(), ensureDirectory: (directory) => mkdir(directory, { recursive: true }), migrationDirectory,
    defaultAttachmentRoot: path.join(defaultDataRoot, 'attachments'), defaultAgentWorkspace: path.join(defaultDataRoot, 'agent-workspace') });
  const attachmentRootChange = createAttachmentRootChange({ settings: bootstrapSettings, getAgentWorkspace: async () => (await setup.status()).agentWorkspace,
    getAdditionalProtectedPaths: async (configuration) => configuration.embedded
      ? [embeddedPaths(await resolveCurrentEmbeddedRoot(), configuration.embedded.version).data] : [],
    runCutover: (work) => setupCutover.save(work),
    pick: async () => {
      const result = await dialog.showOpenDialog(window!, { title: nativeDesktopText(getEffectiveLocale(), 'newAttachmentFolder'), properties: ['openDirectory', 'createDirectory'] });
      return result.canceled ? null : result.filePaths[0] ?? null;
    },
    open: async (directory) => { const error = await shell.openPath(directory); if (error) throw new Error('無法開啟附件資料夾。'); },
  });
  let provisionAbort: AbortController | undefined;
  const provisioner = new EmbeddedPostgresProvisioner(createNodeProvisionerDeps({ log: embeddedLog,
    ensureDatabase: async (adminUrl, name) => {
      const pool = createPool(adminUrl);
      try {
        const found = await pool.query('SELECT 1 FROM pg_database WHERE datname=$1', [name]);
        if (found.rows.length === 0) await pool.query(`CREATE DATABASE "${name}"`);
      } finally { await pool.end(); }
    },
    saveBootstrap: (configuration) => bootstrapSettings.save({ ...configuration, attachmentRoot: path.join(defaultDataRoot, 'attachments') }),
    registerServer: (server) => { embeddedServer = server; } }));
  const embedded: EmbeddedSetupPort = {
    async start() {
      if (provisionAbort || embeddedServer) throw new Error('Embedded PostgreSQL is already provisioned or running');
      const controller = new AbortController();
      provisionAbort = controller;
      try {
        await provisioner.provision({ signal: controller.signal,
          onProgress: (event) => { if (!view.isDestroyed()) view.send(SETUP_PROGRESS_CHANNEL, event); } });
      } finally { provisionAbort = undefined; }
    },
    cancel() { provisionAbort?.abort(); },
    changePassword: (password) => changeEmbeddedPassword({ load: () => bootstrapSettings.load(), save: (configuration) => bootstrapSettings.save(configuration),
      setRolePassword: (url, verifier) => setRolePassword((poolUrl) => createPool(poolUrl), url, verifier), log: embeddedLog }, password),
    async connectionInfo() {
      const configuration = await bootstrapSettings.load();
      if (!configuration?.embedded) throw new Error('Embedded PostgreSQL is not configured');
      const url = new URL(configuration.databaseUrl);
      return { version: configuration.embedded.version, host: url.hostname, port: Number(url.port), username: decodeURIComponent(url.username),
        database: decodeURIComponent(url.pathname.slice(1)), url: configuration.databaseUrl, password: decodeURIComponent(url.password) };
    },
  };
  // Installer-time mode: no services exist, so success only needs the embedded server stopped before exit 0.
  const setupSession = setupOnly ? createFirstRunSetupSession({ cancelProvision: () => embedded.cancel(),
    stopServices: () => stopEmbeddedServer(), exit: (code) => app.exit(code) }) : undefined;
  const setupRequest = createSetupAdapter({ webContentsId: view.id, rendererUrl, setup, embedded, attachmentRootChange,
    onDiagnostic: reportRuntimeFailure,
    runSetupSave: setupCutover.save,
    chooseAttachmentRoot: async () => {
      const result = await dialog.showOpenDialog(window!, { title: nativeDesktopText(getEffectiveLocale(), 'attachmentFolder'), properties: ['openDirectory', 'createDirectory'] });
      return result.canceled ? null : result.filePaths[0] ?? null;
    },
    chooseAgentWorkspace: async () => {
      const result = await dialog.showOpenDialog(window!, { title: nativeDesktopText(getEffectiveLocale(), 'agentWorkspace'), properties: ['openDirectory', 'createDirectory'] });
      return result.canceled ? null : result.filePaths[0] ?? null;
    },
    restartApplication: () => setupSession ? setupSession.succeeded() : lifecycle.request('restart'),
  });
  const localeRequest = createLocaleIpcAdapter({ webContentsId: view.id, rendererUrl, settings: localeSettings! });
  ipcMain.removeHandler('line-agent:locale');
  ipcMain.handle('line-agent:locale', async (event, payload: unknown) => {
    return localeRequest({ senderId: event.sender.id, url: event.senderFrame?.url ?? '' }, payload);
  });
  updateCheck ??= createUpdateCheckService({ currentVersion: app.getVersion(), fetch: (url, init) => net.fetch(url, init),
    canAutoInstall: app.isPackaged, packaged: app.isPackaged, getUpdater: loadAppUpdater, prepareInstall: () => lifecycle.prepareExit(),
    isIdle: isAppIdle,
    onAutoInstall: reportAutoInstallEvent,
    store: createFileUpdateCheckStore(path.join(app.getPath('userData'), 'update-check.json')),
    openExternal: (url) => shell.openExternal(url),
    onChange: (state) => { if (window && !window.isDestroyed()) window.webContents.send(UPDATE_CHECK_STATE_CHANNEL, state); } });
  const autoStartRequest = createAutoStartIpcAdapter({ webContentsId: view.id, rendererUrl, service: getAutoStart() });
  ipcMain.removeHandler(AUTO_START_CHANNEL);
  ipcMain.handle(AUTO_START_CHANNEL, (event, payload: unknown) => autoStartRequest({ senderId: event.sender.id, url: event.senderFrame?.url ?? '' }, payload));
  const updateCheckRequest = createUpdateCheckIpcAdapter({ webContentsId: view.id, rendererUrl, service: updateCheck });
  ipcMain.removeHandler(UPDATE_CHECK_CHANNEL);
  ipcMain.handle(UPDATE_CHECK_CHANNEL, (event, payload: unknown) => updateCheckRequest({ senderId: event.sender.id, url: event.senderFrame?.url ?? '' }, payload));
  if (!setupOnly) void updateCheck.start().catch(() => undefined);
  environmentCheck ??= new EnvironmentCheckService({
    chrome: async () => {
      try { await locateChrome(); return { status: 'ok' }; }
      catch (error) { return { status: error instanceof BridgeError && error.code === 'CHROME_NOT_FOUND' ? 'missing' : 'unknown' }; }
    },
    // Same detection as the Chrome login setup status and the download bridge: the verified store copy, then the discovery of the installed extension.
    lineExtension: async () => {
      if (!environmentLtsm) return { status: 'unknown' };
      const stored = await environmentLtsm.status();
      if (stored.kind === 'available') return { status: 'ok', version: stored.version };
      const found = await discoverLtsmAssets();
      if (found.kind === 'found') return { status: 'ok', version: found.match.extensionVersion };
      return { status: 'missing', version: found.kind === 'wrong-version' ? found.detected[0]?.extensionVersion ?? null : null };
    },
    lineDesktop: () => probeDesktopLine(),
    providerStatus: async (provider) => {
      if (!environmentBridge) throw new Error('Agent bridge is not ready');
      return environmentBridge.getAuthStatus(provider);
    },
    agyInstall: async () => {
      if (!environmentBridge) throw new Error('Agent bridge is not ready');
      const health = await environmentBridge.health('agy');
      return { installed: health.installed, version: 'version' in health ? health.version : null };
    },
    openExternal: (url) => shell.openExternal(url),
    onChange: () => { if (window && !window.isDestroyed()) window.webContents.send(ENVIRONMENT_CHECK_CHANGED_CHANNEL); },
  });
  const environmentCheckRequest = createEnvironmentCheckIpcAdapter({ webContentsId: view.id, rendererUrl, service: environmentCheck });
  ipcMain.removeHandler(ENVIRONMENT_CHECK_CHANNEL);
  ipcMain.handle(ENVIRONMENT_CHECK_CHANNEL, (event, payload: unknown) => environmentCheckRequest({ senderId: event.sender.id, url: event.senderFrame?.url ?? '' }, payload));
  ipcMain.removeHandler('line-agent:request'); ipcMain.removeHandler('line-agent:read'); ipcMain.removeHandler('line-agent:setup');
  ipcMain.handle('line-agent:request', (event, payload: unknown) => request({ senderId: event.sender.id, url: event.senderFrame?.url ?? '' }, payload));
  ipcMain.handle('line-agent:read', (event, payload: unknown) => read({ senderId: event.sender.id, url: event.senderFrame?.url ?? '' }, payload));
  ipcMain.handle('line-agent:setup', (event, payload: unknown) => setupRequest({ senderId: event.sender.id, url: event.senderFrame?.url ?? '' }, payload));
  registerMainWindowReadyDisplay(window, {
    headless: headlessPackagedSmoke,
    runtimeInventory: runtimeInventoryMode,
    maximized: !setupOnly && savedGeometry?.maximized === true,
  });
  if (setupSession) window.on('close', () => { void setupSession.windowClosed().catch(() => undefined); });
  else window.on('close', (event) => { windowGeometryPersistence?.flush(); if (!lifecycle.onClose()) event.preventDefault(); });
  if (process.platform === 'win32') {
    window.on('session-end', () => runSessionEndSteps([
      () => console.info('[desktop-lifecycle] session_end'),
      () => windowGeometryPersistence?.flush(),
      stopEmbeddedServerForSessionEnd,
    ]));
  }
  if (rendererUrl.startsWith('file:')) await window.loadFile(rendererFile);
  else await window.loadURL(rendererUrl);
}

async function runRuntimeInventorySession(): Promise<void> {
  const channels = [...((ipcMain as unknown as { _invokeHandlers?: Map<string, unknown> })._invokeHandlers?.keys() ?? [])];
  const resourceSnapshot = () => ({ capturedAt: new Date().toISOString(), appListenerCount: app.eventNames().reduce((sum, name) => sum + app.listenerCount(name), 0),
    ipcListenerCount: ipcMain.eventNames().reduce((sum, name) => sum + ipcMain.listenerCount(name), 0),
    activeResources: process.getActiveResourcesInfo(), rssBytes: process.memoryUsage().rss });
  const whitelistPattern = /friend[-_ ]?whitelist|friendWhitelist|whitelistDispatcher/i;
  const whitelistListenerCount = [...app.eventNames(), ...ipcMain.eventNames()].filter((name) => whitelistPattern.test(String(name)))
    .reduce((sum, name) => sum + app.listenerCount(name) + ipcMain.listenerCount(name as string), 0);
  console.log(JSON.stringify({ marker: 'LINEJS_RUNTIME_INVENTORY_READY', pid: process.pid, featureEnabled: false, serviceName: service.constructor.name,
    ipcInvokeChannels: channels, whitelistInvokeChannels: channels.filter((name) => whitelistPattern.test(name)), whitelistListenerCount,
    whitelistTimerCount: process.getActiveResourcesInfo().filter((resource) => resource === 'Timeout').length,
    ...resourceSnapshot() }));
  const idleStartedAt = Date.now();
  await delay(Math.max(0, Number(process.env.LINEJS_RUNTIME_INVENTORY_IDLE_SOAK_MS) || 0) + 500);
  console.log(JSON.stringify({ marker: 'LINEJS_RUNTIME_INVENTORY_IDLE_END', idleSoakElapsedMs: Date.now() - idleStartedAt, ...resourceSnapshot() }));
  const signalPath = process.env.LINEJS_RUNTIME_INVENTORY_SIGNAL_DIR;
  async function waitForSignal(name: string) {
    if (!signalPath) throw new Error('Runtime inventory signal directory was not configured');
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try { await access(path.join(signalPath, name)); return; }
      catch { await delay(25); }
    }
    throw new Error(`Runtime inventory observer did not acknowledge ${name}`);
  }

  let child: ReturnType<typeof utilityProcess.fork> | undefined;
  const spawnedProcesses: Promise<void>[] = [];
  const spawnedProcessPids: number[] = [];
  let statusEvents = 0;
  const workers = createUtilityWorkerGateway({
    spawn: () => {
      child = utilityProcess.fork(path.join(appDir, 'runtime-inventory-worker.mjs'), [], { serviceName: 'runtime-inventory-fixture', stdio: 'inherit' });
      spawnedProcesses.push(new Promise((resolve) => child!.once('spawn', () => resolve())));
      child.once('spawn', () => { if (child?.pid) spawnedProcessPids.push(child.pid); });
      return child;
    },
    pollIntervalMs: 60_000,
    responseTimeoutMs: 5_000,
    stopTimeoutMs: 5_000,
  });
  workers.onEvent(async (_workerInstanceId, event) => {
    if (event.type === 'status' && event.message?.startsWith('inventory-')) statusEvents += 1;
  });
  const admissionBindings = Array.from({ length: MAX_UTILITY_WORKERS }, (_, index) => ({ accountId: `runtime-cap-${index}`,
    workerInstanceId: `runtime-cap-worker-${index}`, controlEpoch: 1, mode: 'MONITOR_ONLY' as const }));
  await Promise.all(admissionBindings.map((binding) => workers.start(binding.accountId, binding)));
  await Promise.all(spawnedProcesses);
  const admissionAtCap = workers.inventory?.() ?? null;
  console.log(JSON.stringify({ marker: 'LINEJS_RUNTIME_INVENTORY_CAP_READY', workerPids: [...spawnedProcessPids], inventory: admissionAtCap }));
  await waitForSignal('cap-continue');
  let fifthWorkerRejected = false;
  try { await workers.start('runtime-cap-overflow', { accountId: 'runtime-cap-overflow', workerInstanceId: 'runtime-cap-overflow-worker',
    controlEpoch: 1, mode: 'MONITOR_ONLY' }); }
  catch (error) { fifthWorkerRejected = error instanceof Error && /global worker limit/i.test(error.message); }
  await workers.shutdown();
  const admissionAfterShutdown = workers.inventory?.() ?? null;
  const workerAdmission = { configuredCap: MAX_UTILITY_WORKERS, acceptedAtCap: admissionAtCap?.activeWorkers ?? null,
    fifthWorkerRejected, activeWhenRejected: admissionAtCap?.activeWorkers ?? null, afterShutdown: admissionAfterShutdown };
  const binding = { accountId: 'runtime-inventory', workerInstanceId: `runtime-${Date.now()}`, controlEpoch: 1, mode: 'MONITOR_ONLY' as const };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  try {
    await workers.start(binding.accountId, binding);
    await spawnedProcesses.at(-1);
    const workloadWorkerPid = spawnedProcessPids.at(-1) ?? null;
    console.log(JSON.stringify({ marker: 'LINEJS_RUNTIME_INVENTORY_WORKER_READY', workerPid: workloadWorkerPid,
      inventory: workers.inventory?.() ?? null }));
    await waitForSignal('burst-continue');
    await new Promise<void>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error(`Utility-worker runtime inventory exceeded 30-second deadline; statusEvents=${statusEvents}; inventory=${JSON.stringify(workers.inventory?.())}`)), 30_000);
      child!.postMessage({ type: 'runtimeInventoryBurst', count: 10_000 });
      poll = setInterval(() => { if (statusEvents >= 10_000) { if (poll) clearInterval(poll); resolve(); } }, 10);
    });
    const during = workers.inventory?.() ?? null;
    await workers.shutdown();
    console.log(JSON.stringify({ marker: 'LINEJS_RUNTIME_INVENTORY_BURST', statusEvents, idleSoakElapsedMs: Date.now() - idleStartedAt,
      workerAdmission, during, afterShutdown: workers.inventory?.() ?? null,
      workloadWorkerPid,
      ...resourceSnapshot() }));
  } finally {
    if (timeout) clearTimeout(timeout);
    if (poll) clearInterval(poll);
    await workers.shutdown();
  }
}

function updateTrayMenu() {
  tray?.setContextMenu(Menu.buildFromTemplate([
    { label: nativeDesktopText(getEffectiveLocale(), 'showConsole'), click: () => { window?.show(); window?.focus(); } },
    { label: nativeDesktopText(getEffectiveLocale(), 'quit'), click: () => void lifecycle.quit() },
  ]));
}

function createTray() {
  const icon = nativeImage.createFromPath(appIconFile);
  if (icon.isEmpty()) throw new Error(`Application icon could not be loaded: ${appIconFile}`);
  tray = new Tray(icon);
  tray.setToolTip('LINE Agent Assistant');
  updateTrayMenu();
  tray.on('double-click', () => window?.show());
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();

const firstRunSetupOnly = isFirstRunSetupMode(process.argv);
const initialCommand = parseDesktopCommand(process.argv.slice(1));

if (!hasSingleInstanceLock) {
  if (firstRunSetupOnly) app.exit(0);
  else app.quit();
} else if (initialCommand === 'quit') {
  // A command launched without another primary instance has nothing to drain.
  app.exit(0);
} else if (firstRunSetupOnly) {
  // Installer-time mode: only the setup window and the embedded provisioner; no services, tray or inventory.
  app.on('window-all-closed', () => { /* exit is owned by the setup session */ });
  app.whenReady().then(async () => {
    await initializeLocaleSettings();
    const decision = await decideFirstRunSetup({ hasLock: hasSingleInstanceLock, bootstrapExists: async () => (await new BootstrapSettings().load()) !== null });
    if (decision === 'exit') { app.exit(0); return; }
    installSecurity();
    await createWindow(true);
  }).catch(async (error: unknown) => { reportRuntimeFailure(diagnosticFailure('startup', 'bootstrap', error)); await earlyAudit?.flush(); app.exit(1); });
} else {
  app.on('second-instance', (_event, commandLine) => {
    console.info('[desktop-lifecycle] second_instance_received');
    routeSecondInstance(commandLine.slice(1), (command, requestOptions) => lifecycle.request(command, requestOptions), () => {
      if (!window) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    }, (classification, command) => console.info(`[desktop-lifecycle] second_instance_${classification}${command ? ` command=${command}` : ''}`));
  });

  app.whenReady().then(async () => {
    await initializeLocaleSettings();
    if (!headlessPackagedSmoke && !runtimeInventoryMode) await getAutoStart().sync().catch((error: unknown) => console.warn('[auto-start] sync failed', error instanceof Error ? error.message : error));
    installSecurity();
    try { await initializeServices(); }
    catch (error) { reportRuntimeFailure(diagnosticFailure('startup', 'bootstrap', error)); service = createDisconnectedFacade('System startup failed. Check configuration and System Errors.'); }
    await createWindow();
    if (runtimeInventoryMode) {
      await runRuntimeInventorySession();
      await service.shutdown();
      window?.destroy();
      await delay(500);
      console.log(JSON.stringify({ marker: 'LINEJS_RUNTIME_INVENTORY_SHUTDOWN', capturedAt: new Date().toISOString(), activeResources: process.getActiveResourcesInfo(),
        appListenerCount: app.eventNames().reduce((sum, name) => sum + app.listenerCount(name), 0),
        ipcListenerCount: ipcMain.eventNames().reduce((sum, name) => sum + ipcMain.listenerCount(name), 0), rssBytes: process.memoryUsage().rss }));
      app.exit(0);
      return;
    }
    if (!headlessPackagedSmoke) createTray();
    lifecycleRunning = true;
    markLifecycleRunning();
    lifecycle.markRunning();
  }).catch(async (error: unknown) => {
    reportRuntimeFailure(diagnosticFailure('startup', 'bootstrap', error));
    try { await earlyAudit?.flush(); }
    finally { lifecycle.request('quit'); lifecycleRunning = true; markLifecycleRunning(); lifecycle.markRunning(); }
  });
  app.on('window-all-closed', () => { /* keep tray resident */ });
  app.on('activate', () => { if (headlessPackagedSmoke) return; if (window) window.show(); else void createWindow(); });
  app.on('before-quit', (event) => { windowGeometryPersistence?.flush(); if (lifecycle && !lifecycle.onBeforeQuit()) event.preventDefault(); });
}
