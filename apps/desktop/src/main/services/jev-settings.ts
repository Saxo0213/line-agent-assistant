import type { SecretStore } from './secret-store.js';
import type { JevUsageTracker, JevUsageView } from './jev-usage.js';

/** Fixed name of the Jev (TypeSafe AI) API key in the secret store. */
export const JEV_API_KEY_SECRET = 'typesafe-jev-api-key';

export const JEV_DAILY_LIMIT_MAX = 1_000_000;

export interface JevSettingsFlag {
  getJevEnabled(): Promise<boolean>;
  setJevEnabled(enabled: boolean): Promise<void>;
  getJevDailyLimit(): Promise<number | null>;
  setJevDailyLimit(dailyLimit: number | null): Promise<void>;
}

export type JevSettingsStatus = { enabled: boolean; hasKey: boolean; dailyLimit: number | null; usage: JevUsageView };

/**
 * Settings of the Jev task-message judge. The enabled flag and the daily limit are in app_settings; the API key is in the DPAPI secret store.
 * Enabled is true only when a key is stored. The daily limit (null = no limit) stays when Jev is turned off.
 */
export class JevSettings {
  constructor(private readonly flag: JevSettingsFlag, private readonly secrets: Pick<SecretStore, 'loadNamed' | 'saveNamed' | 'clearNamed'>,
    private readonly usage: Pick<JevUsageTracker, 'snapshot'>) {}

  /** For later code that calls Jev. The key is null when Jev is off or no key is stored. */
  async read(): Promise<{ enabled: boolean; apiKey: string | null; dailyLimit: number | null }> {
    const apiKey = await this.secrets.loadNamed(JEV_API_KEY_SECRET);
    if (!apiKey) return { enabled: false, apiKey: null, dailyLimit: null };
    const enabled = await this.flag.getJevEnabled();
    if (!enabled) return { enabled: false, apiKey: null, dailyLimit: null };
    return { enabled: true, apiKey, dailyLimit: await this.flag.getJevDailyLimit() };
  }

  async status(): Promise<JevSettingsStatus> {
    const hasKey = (await this.secrets.loadNamed(JEV_API_KEY_SECRET)) !== null;
    return { enabled: hasKey && await this.flag.getJevEnabled(), hasKey, dailyLimit: await this.flag.getJevDailyLimit(), usage: await this.usage.snapshot() };
  }

  async setApiKey(apiKey: string): Promise<JevSettingsStatus> {
    const trimmed = apiKey.trim();
    if (trimmed.length < 1 || trimmed.length > 512) throw new Error('Jev API key length is not valid');
    await this.secrets.saveNamed(JEV_API_KEY_SECRET, trimmed);
    await this.flag.setJevEnabled(true);
    return this.status();
  }

  async disable(): Promise<JevSettingsStatus> {
    await this.flag.setJevEnabled(false);
    await this.secrets.clearNamed(JEV_API_KEY_SECRET);
    return this.status();
  }

  /** A whole number from 1 to 1,000,000, or null for no limit. */
  async setDailyLimit(dailyLimit: number | null): Promise<JevSettingsStatus> {
    if (dailyLimit !== null && (!Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > JEV_DAILY_LIMIT_MAX)) throw new Error('Jev daily limit is not valid');
    await this.flag.setJevDailyLimit(dailyLimit);
    return this.status();
  }
}
