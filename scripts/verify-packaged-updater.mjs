import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { load, dump } from 'js-yaml';

const expected = {
  provider: 'github', owner: 'Saxo0213', repo: 'line-agent-assistant',
  updaterCacheDirName: '@line-agentdesktop-updater',
};

export function validateUpdater(config) {
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(config?.[key], value, `Invalid app-update.yml ${key}: expected ${value}`);
  }
}

export async function verifyPackagedUpdater(resources) {
  validateUpdater(load(await readFile(path.join(resources, 'app-update.yml'), 'utf8')));
}

export async function afterPack({ packager, appOutDir, targets, electronPlatformName }) {
  if (electronPlatformName !== 'win32') return;
  const resources = packager.getResourcesDir(appOutDir);
  // electron-builder's system hook writes the NSIS config before this user hook.
  // The directory-only target omits it, so use the same resolved publish settings.
  if (!targets.some(target => target.name === 'nsis')) {
    const config = { ...packager.config.publish[0], updaterCacheDirName: packager.appInfo.updaterCacheDirName };
    validateUpdater(config);
    await writeFile(path.join(resources, 'app-update.yml'), dump(config), { flag: 'wx' });
  }
  await verifyPackagedUpdater(resources);
}
