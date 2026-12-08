import type { SettingsRepository } from '@line-agent/database';
import { diagnosticFailure } from '@line-agent/contracts';
import type { IpcRequest, IpcResult } from '@line-agent/contracts';
import type { AgentService } from '../../services/agent-service.js';
import type { AttachmentService } from '../../services/attachment-service.js';
import type { JevSettings } from '../../services/jev-settings.js';
import type { OperationalAudit } from '../../services/operational-audit.js';
import { PERSONA_DESCRIPTION_SETTING, PERSONA_LIVELINESS_SETTING, readGlobalPersona } from '../../services/agent-persona.js';
import type { createCoalescedSnapshotPublisher } from '../../domain-event-publisher.js';

const SETTINGS_REQUEST_TYPE_LIST = [
  'getSnapshot', 'getConversationSettings', 'getManualUnsendWindow', 'setManualUnsendWindow',
  'getLineLegyEncrypted', 'setLineLegyEncrypted', 'getLineSquareReceive', 'setLineSquareReceive',
  'getAgentResidentLimits', 'setAgentResidentLimits',
  'getJevSettings', 'setJevApiKey', 'disableJev', 'setJevDailyLimit',
  'getAgentPersona', 'setAgentPersona', 'setConversationSettings',
] as const;

/** The request types that the settings handler serves. */
export const SETTINGS_REQUEST_TYPES: ReadonlySet<string> = new Set<string>(SETTINGS_REQUEST_TYPE_LIST);

export type SettingsRequest = Extract<IpcRequest, { type: typeof SETTINGS_REQUEST_TYPE_LIST[number] }>;

export function isSettingsRequest(request: IpcRequest): request is SettingsRequest {
  return SETTINGS_REQUEST_TYPES.has(request.type);
}

/** The runtime values that the settings handler reads and writes. */
export interface SettingsRuntimeValues {
  conversationSettingsError: string | null;
  conversationSettings: Awaited<ReturnType<SettingsRepository['getConversationSettings']>>;
  agentResidentLimits: Awaited<ReturnType<SettingsRepository['getAgentResidentLimits']>>;
  settingsTail: Promise<void>;
}

/** The holder of the runtime values. Only the get and set signatures that the handler uses. */
export interface SettingsRuntimeHolder {
  get<K extends keyof SettingsRuntimeValues>(key: K): SettingsRuntimeValues[K];
  set<K extends keyof SettingsRuntimeValues>(key: K, value: SettingsRuntimeValues[K]): void;
}

/** The values that the settings handler reads. */
export interface SettingsDispatchDeps {
  /** A getter: the publisher is set after the facade is built. */
  publishSnapshot: () => Pick<ReturnType<typeof createCoalescedSnapshotPublisher>, 'read'>;
  /** The holder of the runtime settings. Each get and set call stays at its place. */
  runtimeSettings: SettingsRuntimeHolder;
  settings: Pick<SettingsRepository, 'getConversationSettings' | 'setConversationSettings' | 'getAppSetting' | 'setAppSetting'
    | 'getLineLegyEncrypted' | 'setLineLegyEncrypted' | 'getLineSquareReceive' | 'setLineSquareReceive' | 'setAgentResidentLimits'>;
  jevSettings: Pick<JevSettings, 'status' | 'setApiKey' | 'setDailyLimit' | 'disable'> | undefined;
  /** A getter: the service is set after the facade is built. */
  attachmentService: () => Pick<AttachmentService, 'setAutomaticAttemptLimit'>;
  /** A getter: the service is set after the facade is built. */
  agentService: () => Pick<AgentService, 'setStatusRotationIntervalSeconds'>;
  /** The facade options object. Each member is called as a method of this object, as before. */
  options: {
    audit?: Pick<OperationalAudit, 'failure'>;
    agent: { setResidentLimits?(limits: { maxResidents?: number; idleMs?: number }): void };
  };
  failure: (requestId: string, code: string, message: string, retryable?: boolean) => IpcResult;
}

/** Serve one settings request. An error goes to the caller, which maps it. */
export async function handleSettingsRequest(request: SettingsRequest, deps: SettingsDispatchDeps): Promise<IpcResult> {
  const { publishSnapshot, runtimeSettings, settings, jevSettings, attachmentService, agentService, options, failure } = deps;
  const requestId = request.requestId;
  if (request.type === 'getSnapshot') return { type: request.type, requestId: request.requestId, ok: true, snapshot: await publishSnapshot().read() };
  if (request.type === 'getConversationSettings') {
    const loadError = runtimeSettings.get('conversationSettingsError');
    if (loadError) return failure(requestId, 'SETTINGS_LOAD_FAILED', loadError, true);
    return { type: request.type, requestId, ok: true, settings: await settings.getConversationSettings() };
  }
  if (request.type === 'getManualUnsendWindow') {
    const saved = await settings.getAppSetting('manual_unsend_window');
    return { type: request.type, requestId, ok: true, window: saved === '7d' ? '7d' : '1h' };
  }
  if (request.type === 'setManualUnsendWindow') {
    await settings.setAppSetting('manual_unsend_window', request.window);
    return { type: request.type, requestId, ok: true, window: request.window };
  }
  if (request.type === 'getLineLegyEncrypted') {
    return { type: request.type, requestId, ok: true, enabled: await settings.getLineLegyEncrypted().catch(() => false) };
  }
  if (request.type === 'setLineLegyEncrypted') {
    await settings.setLineLegyEncrypted(request.enabled);
    return { type: request.type, requestId, ok: true, enabled: request.enabled };
  }
  if (request.type === 'getLineSquareReceive') {
    return { type: request.type, requestId, ok: true, enabled: await settings.getLineSquareReceive().catch(() => false) };
  }
  if (request.type === 'setLineSquareReceive') {
    await settings.setLineSquareReceive(request.enabled);
    return { type: request.type, requestId, ok: true, enabled: request.enabled };
  }
  if (request.type === 'getAgentResidentLimits') {
    return { type: request.type, requestId, ok: true, limits: runtimeSettings.get('agentResidentLimits') };
  }
  if (request.type === 'setAgentResidentLimits') {
    await settings.setAgentResidentLimits(request.limits);
    runtimeSettings.set('agentResidentLimits', request.limits);
    options.agent.setResidentLimits?.({ maxResidents: request.limits.maxResidents, idleMs: request.limits.idleMinutes * 60_000 });
    return { type: request.type, requestId, ok: true, limits: request.limits };
  }
  if (request.type === 'getJevSettings' || request.type === 'setJevApiKey' || request.type === 'disableJev' || request.type === 'setJevDailyLimit') {
    if (!jevSettings) return failure(requestId, 'JEV_SETTINGS_UNAVAILABLE', 'The secret store is not available.');
    const status = request.type === 'getJevSettings' ? await jevSettings.status()
      : request.type === 'setJevApiKey' ? await jevSettings.setApiKey(request.apiKey)
        : request.type === 'setJevDailyLimit' ? await jevSettings.setDailyLimit(request.dailyLimit) : await jevSettings.disable();
    return { type: request.type, requestId, ok: true, enabled: status.enabled, hasKey: status.hasKey, dailyLimit: status.dailyLimit, usage: status.usage };
  }
  if (request.type === 'getAgentPersona') return { type: request.type, requestId, ok: true, persona: await readGlobalPersona(settings) };
  if (request.type === 'setAgentPersona') {
    const description = request.persona.description.trim();
    await settings.setAppSetting(PERSONA_DESCRIPTION_SETTING, description);
    await settings.setAppSetting(PERSONA_LIVELINESS_SETTING, request.persona.liveliness);
    return { type: request.type, requestId, ok: true, persona: { description, liveliness: request.persona.liveliness } };
  }
  if (request.type === 'setConversationSettings') {
    let resolve!: (value: IpcResult) => void;
    const result = new Promise<IpcResult>((done) => { resolve = done; });
    runtimeSettings.set('settingsTail', runtimeSettings.get('settingsTail').then(async () => {
      await settings.setConversationSettings(request.settings);
      runtimeSettings.set('conversationSettings', request.settings);
      runtimeSettings.set('conversationSettingsError', null);
      attachmentService().setAutomaticAttemptLimit(request.settings.attachmentAutoAttemptLimit);
      agentService().setStatusRotationIntervalSeconds(request.settings.agentStatusRotationIntervalSeconds);
      resolve({ type: request.type, requestId, ok: true, settings: request.settings });
    }).catch((error: unknown) => {
      options.audit?.failure(diagnosticFailure('database', 'persist', error), { requestId });
      resolve(failure(requestId, 'SETTINGS_SAVE_FAILED', 'Unable to save settings', true));
    }));
    return await result;
  }
  // The guard makes this line unreachable.
  throw new Error('Unreachable: unknown settings request type');
}
