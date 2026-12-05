import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { RestartNotice } from './restart-command-service.js';

/**
 * The "restarted" reply that the LINE `/restart` command owes after a restart. One small JSON file in userData.
 * `load` reads the file once at start. `pending` returns only that notice, never one saved in this process,
 * so a LINE reconnect while the restart waits for idle cannot send the reply early.
 */
export function createRestartNoticeStore(filePath: string) {
  let loaded: RestartNotice | null = null;
  let savedHere = false;
  return {
    async load(): Promise<void> {
      try {
        const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'));
        const { accountId, chatId } = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>;
        loaded = typeof accountId === 'string' && accountId !== '' && typeof chatId === 'string' && chatId !== '' ? { accountId, chatId } : null;
      } catch { loaded = null; }
    },
    pending(): RestartNotice | null { return loaded; },
    async save(next: RestartNotice): Promise<void> {
      const temp = `${filePath}.tmp`;
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(temp, JSON.stringify({ accountId: next.accountId, chatId: next.chatId }), 'utf8');
      await rename(temp, filePath);
      savedHere = true;
    },
    /** Clears the loaded notice. The file stays when this process saved a newer notice. */
    async clear(): Promise<void> {
      loaded = null;
      if (!savedHere) await rm(filePath, { force: true });
    },
    /** Removes the file that this process saved. */
    async discard(): Promise<void> {
      savedHere = false;
      await rm(filePath, { force: true });
    },
  };
}
