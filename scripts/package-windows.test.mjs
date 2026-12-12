import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { getPath7za } from 'app-builder-lib/out/toolsets/7zip.js';
import { buildBlockMap } from 'app-builder-lib/out/targets/blockmap/blockmap.js';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Arch, Platform } from 'electron-builder';
import { load } from 'js-yaml';
import { packageOptions, verifyReleaseFiles, verifyUpdateManifest } from './package-windows.mjs';
import { afterPack, validateUpdater, verifyPackagedUpdater } from './verify-packaged-updater.mjs';

const config = load(await readFile(new URL('../electron-builder.yml', import.meta.url), 'utf8'));
const updaterCacheDirName = '@line-agentdesktop-updater';

test('one x64 release build produces NSIS and ZIP with separate artifact names, never prepackaged', () => {
  assert.deepEqual(packageOptions(['release']).targets.get(Platform.WINDOWS).get(Arch.x64), ['nsis', 'zip']);
  assert.deepEqual(packageOptions(['dir']).targets.get(Platform.WINDOWS).get(Arch.x64), ['dir']);
  assert.equal(packageOptions(['release']).publish, 'never');
  assert.throws(() => packageOptions(['release', '--prepackaged', 'release/win-unpacked']));
  assert.equal(config.win.artifactName, 'LINE-Agent-Assistant-${version}.${ext}');
  assert.equal(config.nsis.artifactName, '${productName}-${version}-Setup-${arch}.${ext}');
  assert.equal(config.afterPack, './scripts/verify-packaged-updater.mjs');
});

test('Windows directory smoke has updater settings, NSIS requires the native file before creating artifacts', async t => {
  const resources = await mkdtemp(path.join(tmpdir(), 'line-update-test-'));
  t.after(() => rm(resources, { recursive: true, force: true }));
  const packager = { config, getResourcesDir: () => resources, appInfo: { updaterCacheDirName } };
  const event = { packager, appOutDir: resources, electronPlatformName: 'win32', targets: [{ name: 'nsis' }, { name: 'zip' }] };
  await assert.rejects(afterPack(event), { code: 'ENOENT' });
  await afterPack({ ...event, targets: [] });
  await verifyPackagedUpdater(resources);
  await afterPack(event);
  await writeFile(path.join(resources, 'app-update.yml'), 'provider: github\nowner: Saxo0213\nrepo: LINEJS\n');
  await assert.rejects(afterPack(event), /Invalid app-update.yml repo/);
});

test('missing or incorrect updater fields fail closed', () => {
  const valid = { ...config.publish[0], updaterCacheDirName };
  validateUpdater(valid);
  for (const key of ['provider', 'owner', 'repo', 'updaterCacheDirName']) {
    for (const invalid of [undefined, 'wrong']) assert.throws(() => validateUpdater({ ...valid, [key]: invalid }), /Invalid app-update.yml/);
  }
});

test('the update manifest points exclusively to the installer for this release', () => {
  const setup = 'LINE-Agent-Assistant-1.2.3-Setup-x64.exe';
  const manifest = { version: '1.2.3', path: setup, files: [{ url: setup }] };
  verifyUpdateManifest(manifest, '1.2.3');
  assert.throws(() => verifyUpdateManifest(manifest, '1.2.2'));
  assert.throws(() => verifyUpdateManifest({ ...manifest, files: [...manifest.files, { url: 'portable.zip' }] }, '1.2.3'));
});

test('release checks compare both archives, both hashes, setup size and the actual blockmap', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'line-update-artifacts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'win-unpacked');
  await mkdir(path.join(cwd, 'resources'), { recursive: true });
  const updater = path.join(cwd, 'resources', 'app-update.yml');
  await writeFile(updater, JSON.stringify({ ...config.publish[0], updaterCacheDirName }));
  const setup = path.join(root, 'LINE Agent Assistant-1.2.3-Setup-x64.exe');
  const zip = path.join(root, 'LINE-Agent-Assistant-1.2.3.zip');
  const sevenZip = await getPath7za();
  const archive = (format, name) => execFileSync(sevenZip, ['a', format, name, 'resources/app-update.yml'], { cwd, windowsHide: true });
  archive('-t7z', setup);
  archive('-tzip', zip);
  const { size, sha512 } = await buildBlockMap(setup, 'gzip', setup + '.blockmap');
  const url = 'LINE-Agent-Assistant-1.2.3-Setup-x64.exe';
  const manifest = { version: '1.2.3', path: url, sha512, files: [{ url, size, sha512 }] };
  const writeManifest = data => writeFile(path.join(root, 'latest.yml'), JSON.stringify(data));
  const verify = () => verifyReleaseFiles(root, '1.2.3');
  await writeManifest(manifest);
  await verify();
  await writeManifest({ ...manifest, sha512: 'wrong' });
  await assert.rejects(verify, /latest.yml SHA-512 mismatch/);
  for (const field of ['size', 'sha512']) {
    await writeManifest({ ...manifest, files: [{ ...manifest.files[0], [field]: 'wrong' }] });
    await assert.rejects(verify, /Installer .* mismatch/);
  }
  await writeManifest(manifest);
  await writeFile(setup + '.blockmap', 'wrong');
  await assert.rejects(verify, /blockmap mismatch/);
  await rm(zip);
  await writeFile(updater, 'wrong');
  archive('-tzip', zip);
  await writeFile(updater, JSON.stringify({ ...config.publish[0], updaterCacheDirName }));
  await assert.rejects(verify, /mismatched resources/);
});
