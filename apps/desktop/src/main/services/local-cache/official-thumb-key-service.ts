// Stores the thumbnail key of one official LINE account. The key is sealed with DPAPI (CurrentUser).
// Spec: docs/architecture/official-line-local-media-cache.md, section "縮圖". No network is used.
// Never log or audit the key, a block, a path or an id. Never write the raw key to a file or to a setting.

import type { SecretBackend } from '../secret-store.js';

export const THUMB_KEY_BYTES = 16;

/** The persisted record. `keyProtected` is the base64 of the DPAPI blob. */
export interface StoredThumbKey {
  readonly accountId: string;
  readonly buildVersion: string;
  readonly keyProtected: string;
  readonly verifiedAt: string;
}

export interface OfficialThumbKeySettings {
  getOfficialThumbKey(): Promise<unknown>;
  /** A null value removes the record. */
  setOfficialThumbKey(value: StoredThumbKey | null): Promise<void>;
}

export interface OfficialThumbKeyServiceDeps {
  readonly settings: OfficialThumbKeySettings;
  readonly secret: SecretBackend;
  /** The LINE build version that the build trust observed last, or null when none is known. */
  readonly currentBuildVersion: () => Promise<string | null> | string | null;
  readonly clock?: () => Date;
}

function readStored(value: unknown): StoredThumbKey | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const { accountId, buildVersion, keyProtected, verifiedAt } = record;
  if (typeof accountId !== 'string' || accountId.length === 0) return null;
  if (typeof buildVersion !== 'string' || buildVersion.length === 0) return null;
  if (typeof keyProtected !== 'string' || keyProtected.length === 0 || keyProtected.length > 4096) return null;
  if (typeof verifiedAt !== 'string' || verifiedAt.length === 0) return null;
  return { accountId, buildVersion, keyProtected, verifiedAt };
}

export class OfficialThumbKeyService {
  readonly #settings: OfficialThumbKeySettings;
  readonly #secret: SecretBackend;
  readonly #currentBuildVersion: OfficialThumbKeyServiceDeps['currentBuildVersion'];
  readonly #clock: () => Date;

  constructor(deps: OfficialThumbKeyServiceDeps) {
    this.#settings = deps.settings;
    this.#secret = deps.secret;
    this.#currentBuildVersion = deps.currentBuildVersion;
    this.#clock = deps.clock ?? (() => new Date());
  }

  /** The observed LINE build version, or null when it is unknown or cannot be read. */
  async buildVersion(): Promise<string | null> {
    try { return (await this.#currentBuildVersion()) ?? null; } catch { return null; }
  }

  /**
   * A new 16-byte copy of the key, or null. The caller clears the copy.
   * A key of another build is removed. An unknown build keeps the record, but gives no key.
   */
  async getKey(accountId: string): Promise<Buffer | null> {
    try {
      const stored = readStored(await this.#settings.getOfficialThumbKey());
      if (stored === null || stored.accountId !== accountId) return null;
      const current = await this.buildVersion();
      if (current === null) return null;
      if (stored.buildVersion !== current) {
        await this.clear();
        return null;
      }
      const cipher = Buffer.from(stored.keyProtected, 'base64');
      let plain: Uint8Array;
      try { plain = await this.#secret.unprotect(cipher); } finally { cipher.fill(0); }
      try {
        if (plain.length !== THUMB_KEY_BYTES) return null;
        return Buffer.from(plain);
      } finally {
        plain.fill(0);
      }
    } catch { return null; }
  }

  /** Seals a copy of `key` and saves it. The caller still owns `key` and clears it. */
  async store(accountId: string, buildVersion: string, key: Buffer): Promise<void> {
    const plain = Buffer.from(key);
    try {
      const sealed = await this.#secret.protect(plain);
      await this.#settings.setOfficialThumbKey({ accountId, buildVersion, keyProtected: Buffer.from(sealed).toString('base64'),
        verifiedAt: this.#clock().toISOString() });
    } finally {
      plain.fill(0);
    }
  }

  async clear(): Promise<void> {
    try { await this.#settings.setOfficialThumbKey(null); } catch { /* the next read finds the same record and clears it again */ }
  }
}
