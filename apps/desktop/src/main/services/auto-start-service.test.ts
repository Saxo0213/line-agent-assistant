import { describe, expect, it } from 'vitest';
import { createAutoStartService, type AutoStartStore, type LoginItemSettings } from './auto-start-service.js';

function setup(saved: boolean | null, packaged: boolean) {
  const calls: LoginItemSettings[] = [];
  const store: AutoStartStore = { load: async () => saved, save: async (enabled) => { saved = enabled; } };
  const service = createAutoStartService({ store, setLoginItemSettings: (settings) => calls.push(settings), execPath: 'C:\\app\\app.exe', appPath: 'D:\\src\\app', packaged });
  return { service, calls, saved: () => saved };
}

describe('auto start service', () => {
  it('treats a missing value as on and registers the packaged executable without arguments', async () => {
    const { service, calls } = setup(null, true);
    expect(await service.get()).toBe(true);
    await service.sync();
    expect(calls).toEqual([{ openAtLogin: true, path: 'C:\\app\\app.exe', args: [] }]);
  });

  it('passes the app folder when not packaged and removes the same entry when off', async () => {
    const { service, calls } = setup(false, false);
    await service.sync();
    expect(calls).toEqual([{ openAtLogin: false, path: 'C:\\app\\app.exe', args: ['D:\\src\\app'] }]);
  });

  it('saves and applies a change at once', async () => {
    const { service, calls, saved } = setup(null, true);
    expect(await service.set(false)).toBe(false);
    expect(saved()).toBe(false);
    expect(calls).toEqual([{ openAtLogin: false, path: 'C:\\app\\app.exe', args: [] }]);
  });
});
