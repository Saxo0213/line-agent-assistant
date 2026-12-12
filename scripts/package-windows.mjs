import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Arch, build, Platform } from 'electron-builder';
import { getPath7za } from 'app-builder-lib/out/toolsets/7zip.js';
import { buildBlockMap } from 'app-builder-lib/out/targets/blockmap/blockmap.js';
import { load } from 'js-yaml';
import { verifyPackagedUpdater } from './verify-packaged-updater.mjs';

export function packageOptions(args) {
  assert.ok(args.length === 1 && ['dir', 'release'].includes(args[0]), 'Expected dir or release without additional builder flags');
  return {
    config: 'electron-builder.yml', publish: 'never',
    targets: Platform.WINDOWS.createTarget(args[0] === 'dir' ? ['dir'] : ['nsis', 'zip'], Arch.x64),
  };
}

export function verifyUpdateManifest(manifest, version) {
  const setup = `LINE-Agent-Assistant-${version}-Setup-x64.exe`;
  assert.equal(manifest.version, version);
  assert.equal(manifest.path, setup);
  assert.deepEqual(manifest.files.map(file => file.url), [setup]);
}

export async function verifyReleaseFiles(root, version) {
  const setup = path.join(root, `LINE Agent Assistant-${version}-Setup-x64.exe`);
  const zip = path.join(root, `LINE-Agent-Assistant-${version}.zip`);
  const manifest = load(await readFile(path.join(root, 'latest.yml'), 'utf8'));
  verifyUpdateManifest(manifest, version);
  const resources = path.join(root, 'win-unpacked', 'resources');
  await verifyPackagedUpdater(resources);
  const expected = await readFile(path.join(resources, 'app-update.yml'));
  const sevenZip = await getPath7za();
  for (const [archive, format] of [[setup, '-t7z'], [zip, '-tzip']]) {
    const { stdout } = await promisify(execFile)(sevenZip, ['x', '-so', format, archive, 'resources/app-update.yml'],
      { windowsHide: true, encoding: 'buffer', maxBuffer: 65536 });
    assert.ok(expected.equals(stdout), `Missing or mismatched resources/app-update.yml in ${archive}`);
  }
  // Regenerate separately: an omitted output path would append to the installer.
  const temp = await mkdtemp(path.join(tmpdir(), 'line-blockmap-'));
  try {
    const check = path.join(temp, 'check.blockmap');
    const { size, sha512 } = await buildBlockMap(setup, 'gzip', check);
    assert.equal(manifest.files[0].size, size, 'Installer size mismatch');
    assert.equal(manifest.sha512, sha512, 'latest.yml SHA-512 mismatch');
    assert.equal(manifest.files[0].sha512, sha512, 'Installer SHA-512 mismatch');
    assert.ok((await readFile(check)).equals(await readFile(setup + '.blockmap')), 'Installer blockmap mismatch');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const artifacts = await build(packageOptions(args));
  await verifyPackagedUpdater('release/win-unpacked/resources');
  if (args[0] === 'release') {
    const { version } = JSON.parse(await readFile('apps/desktop/package.json', 'utf8'));
    const names = artifacts.map(file => path.basename(file));
    for (const name of [`LINE Agent Assistant-${version}-Setup-x64.exe`, `LINE-Agent-Assistant-${version}.zip`]) {
      assert.ok(names.includes(name), `Missing release artifact: ${name}`);
    }
    await verifyReleaseFiles('release', version);
  }
}
