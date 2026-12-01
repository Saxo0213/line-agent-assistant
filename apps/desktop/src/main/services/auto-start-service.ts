import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type LoginItemSettings = { openAtLogin: boolean; path: string; args: string[] };
export type AutoStartStore = { load(): Promise<boolean | null>; save(enabled: boolean): Promise<void> };

/** One file in the app data folder: {"enabled": boolean}. A missing or invalid file means null. */
export function createFileAutoStartStore(filePath: string): AutoStartStore {
  return {
    async load() {
      try {
        const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'));
        const value = typeof parsed === 'object' && parsed !== null ? (parsed as { enabled?: unknown }).enabled : undefined;
        return typeof value === 'boolean' ? value : null;
      } catch { return null; }
    },
    async save(enabled) {
      const temp = `${filePath}.tmp`;
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(temp, JSON.stringify({ enabled }), 'utf8');
      await rename(temp, filePath);
    },
  };
}

type Options = {
  store: AutoStartStore;
  setLoginItemSettings: (settings: LoginItemSettings) => void;
  execPath: string;
  /** The app folder; the unpackaged Electron needs it as the argument. */
  appPath: string;
  packaged: boolean;
};

/** Start at Windows login. No saved value means on. The login item always uses the same path and arguments, so an off value removes the same entry. */
export function createAutoStartService(options: Options) {
  const args = options.packaged ? [] : [options.appPath];
  const apply = (enabled: boolean) => options.setLoginItemSettings({ openAtLogin: enabled, path: options.execPath, args });
  const read = async () => (await options.store.load()) ?? true;
  return {
    get: read,
    /** At app start: bring the login item in line with the saved value. */
    async sync(): Promise<boolean> {
      const enabled = await read();
      apply(enabled);
      return enabled;
    },
    async set(enabled: boolean): Promise<boolean> {
      await options.store.save(enabled);
      apply(enabled);
      return enabled;
    },
  };
}
export type AutoStartService = ReturnType<typeof createAutoStartService>;
