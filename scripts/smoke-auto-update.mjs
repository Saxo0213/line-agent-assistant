import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const updaterEntry = require.resolve('electron-updater');
const updaterRequire = createRequire(updaterEntry);
const { load, dump } = updaterRequire('js-yaml');
const semver = updaterRequire('semver');
const packageJson = JSON.parse(await readFile(path.join(repositoryRoot, 'apps/desktop/package.json'), 'utf8'));
const productName = packageJson.build?.productName ?? 'LINE Agent Assistant';
const updateProtocol = await readFile(path.join(repositoryRoot, 'apps/desktop/src/update-check-protocol.ts'), 'utf8');
const repositoryOwner = updateProtocol.match(/UPDATE_REPO_OWNER\s*=\s*'([^']+)'/)?.[1];
const repositoryName = updateProtocol.match(/UPDATE_REPO_NAME\s*=\s*'([^']+)'/)?.[1];
assert.ok(repositoryOwner && repositoryName, 'Could not read the application update repository constants');

function argumentsFrom(argv) {
  const values = { configDir: path.join(repositoryRoot, 'release/win-unpacked/resources'),
    releaseDir: path.join(repositoryRoot, 'release'), github: false, currentVersion: null };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--github') values.github = true;
    else if (argument === '--config-dir' || argument === '--release-dir' || argument === '--current-version') {
      const value = argv[++index];
      assert.ok(value && !value.startsWith('--'), `Missing value for ${argument}`);
      if (argument === '--config-dir') values.configDir = path.resolve(value);
      else if (argument === '--release-dir') values.releaseDir = path.resolve(value);
      else values.currentVersion = value;
    } else if (argument === '--help' || argument === '-h') {
      process.stdout.write('Usage: node scripts/smoke-auto-update.mjs [--config-dir <resources-dir>] [--release-dir <release-dir>] [--current-version <version>] [--github]\n');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return values;
}

function installerRecord(manifest) {
  assert.ok(manifest && typeof manifest.version === 'string', 'latest.yml has no version');
  assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0, 'latest.yml has no files');
  const setup = manifest.files.find((file) => typeof file.url === 'string' && file.url.toLowerCase().endsWith('.exe'));
  assert.ok(setup, 'latest.yml has no Windows installer entry');
  const name = decodeURIComponent(path.posix.basename(new URL(setup.url, 'http://localhost/').pathname));
  const escapedProductName = productName.split(/\s+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[ -]');
  const setupName = new RegExp(`^${escapedProductName}-\\d+\\.\\d+\\.\\d+-Setup-x64\\.exe$`, 'i');
  assert.match(name, setupName, `Unexpected Windows installer filename: ${name}`);
  assert.ok(typeof setup.sha512 === 'string' && setup.sha512.length > 0, 'Installer metadata has no SHA-512');
  assert.ok(Number.isSafeInteger(setup.size) && setup.size > 0, 'Installer metadata has no valid size');
  return { version: manifest.version, name, sha512: setup.sha512, size: setup.size };
}

function previousPatch(version) {
  const parsed = semver.parse(version);
  assert.ok(parsed && parsed.prerelease.length === 0, `Expected a stable semantic version, got ${version}`);
  if (parsed.patch > 0) return `${parsed.major}.${parsed.minor}.${parsed.patch - 1}`;
  if (parsed.minor > 0) return `${parsed.major}.${parsed.minor - 1}.0`;
  assert.ok(parsed.major > 0, `Cannot derive an older version from ${version}`);
  return `${parsed.major - 1}.0.0`;
}

function assertWindowsInstaller(buffer, fileName) {
  assert.equal(buffer.subarray(0, 2).toString('ascii'), 'MZ', `${fileName} is not a Windows executable`);
  assert.ok(buffer.length >= 0x40, `${fileName} is truncated`);
  const peOffset = buffer.readUInt32LE(0x3c);
  assert.ok(peOffset + 6 <= buffer.length, `${fileName} has an invalid PE offset`);
  assert.equal(buffer.subarray(peOffset, peOffset + 4).toString('ascii'), 'PE\0\0', `${fileName} has no PE signature`);
  const machine = buffer.readUInt16LE(peOffset + 4);
  assert.ok(machine === 0x014c || machine === 0x8664,
    `${fileName} has an unsupported NSIS bootstrap PE machine 0x${machine.toString(16).padStart(4, '0')}; expected x86 (0x014c) or x64 (0x8664)`);
  assert.ok(buffer.includes(Buffer.from('NullsoftInst')), `${fileName} does not contain the expected NSIS installer marker`);
  return machine === 0x014c ? 'x86' : 'x64';
}

function sha512Base64(buffer) {
  return createHash('sha512').update(buffer).digest('base64');
}

function createLocalFeed(metadataText, installerName, installerPath) {
  const server = createServer(async (request, response) => {
    try {
      const requestPath = decodeURIComponent(new URL(request.url ?? '/', 'http://127.0.0.1').pathname).slice(1);
      let content;
      let contentType;
      if (requestPath === 'latest.yml') {
        content = Buffer.from(metadataText);
        contentType = 'text/yaml';
      } else if (requestPath === installerName) {
        content = await readFile(installerPath);
        contentType = 'application/octet-stream';
      } else {
        response.writeHead(404).end('Not found');
        return;
      }
      response.writeHead(200, { 'content-type': contentType, 'content-length': content.length,
        'cache-control': 'no-store', 'accept-ranges': 'none' });
      if (request.method === 'HEAD') response.end();
      else response.end(content);
    } catch (error) {
      response.writeHead(500).end(String(error));
    }
  });
  return server;
}

function waitForChild(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('Electron updater smoke process timed out'));
    }, timeoutMs);
    once(child, 'exit').then(([code, signal]) => {
      clearTimeout(timeout);
      resolve({ code, signal });
    }, (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

function electronHelper({ appConfigPath, cacheDir, userDataDir, currentVersion, updaterEntryPath, executorPath }) {
  return `const { app } = require('electron');
const path = require('node:path');
app.setPath('userData', ${JSON.stringify(userDataDir)});
app.setPath('appData', ${JSON.stringify(path.dirname(userDataDir))});
app.setPath('cache', ${JSON.stringify(cacheDir)});
const { NsisUpdater } = require(${JSON.stringify(updaterEntryPath)});
const { ElectronHttpExecutor } = require(${JSON.stringify(executorPath)});
const adapter = {
  version: ${JSON.stringify(currentVersion)},
  name: ${JSON.stringify(productName)},
  isPackaged: true,
  appUpdateConfigPath: ${JSON.stringify(appConfigPath)},
  userDataPath: ${JSON.stringify(userDataDir)},
  baseCachePath: ${JSON.stringify(cacheDir)},
  whenReady: () => app.whenReady(),
  relaunch: () => {},
  quit: () => app.quit(),
  onQuit: handler => app.once('quit', (_event, code) => handler(code)),
};
const updater = new NsisUpdater(null, adapter);
updater.httpExecutor = new ElectronHttpExecutor();
updater.updateConfigPath = ${JSON.stringify(appConfigPath)};
updater.autoDownload = true;
updater.autoInstallOnAppQuit = false;
updater.disableDifferentialDownload = true;
updater.allowPrerelease = false;
updater.allowDowngrade = false;
updater.logger = { info() {}, warn() {}, error() {} };
app.whenReady().then(async () => {
  try {
    const result = await updater.checkForUpdates();
    if (!result || !result.isUpdateAvailable || !result.downloadPromise) {
      throw new Error('NsisUpdater did not find and automatically download an update');
    }
    const downloadedFiles = await result.downloadPromise;
    process.stdout.write('AUTO_UPDATE_RESULT:' + JSON.stringify({
      currentVersion: ${JSON.stringify(currentVersion)},
      version: result.updateInfo.version,
      files: result.updateInfo.files,
      downloadedFiles,
      installerPath: updater.installerPath,
      autoDownload: updater.autoDownload,
      autoInstallOnAppQuit: updater.autoInstallOnAppQuit,
    }) + '\\n');
    app.exit(0);
  } catch (error) {
    process.stderr.write('AUTO_UPDATE_ERROR:' + (error.stack || error.message || String(error)) + '\\n');
    app.exit(1);
  }
});
`;
}

async function run() {
  assert.equal(process.platform, 'win32', 'This smoke test validates Windows NSIS updates and must run on Windows');
  const options = argumentsFrom(process.argv.slice(2));
  const configPath = path.join(options.configDir, 'app-update.yml');
  // Read the real packaged config first. A missing file intentionally surfaces ENOENT for reproduction.
  const packagedConfig = load(await readFile(configPath, 'utf8'));
  assert.equal(packagedConfig.provider, 'github', 'Packaged app-update.yml must use the GitHub provider');
  assert.ok(typeof packagedConfig.updaterCacheDirName === 'string' && packagedConfig.updaterCacheDirName.length > 0,
    'Packaged app-update.yml has no updater cache directory name');

  let manifestText;
  let metadata;
  let installerPath = null;
  let sourceUrl = null;
  if (options.github) {
    const metadataUrl = `https://github.com/${repositoryOwner}/${repositoryName}/releases/latest/download/latest.yml`;
    const response = await fetch(metadataUrl, { signal: AbortSignal.timeout(30_000) });
    assert.ok(response.ok, `Could not read latest GitHub update metadata: HTTP ${response.status}`);
    manifestText = await response.text();
    metadata = installerRecord(load(manifestText));
    sourceUrl = metadataUrl;
  } else {
    manifestText = await readFile(path.join(options.releaseDir, 'latest.yml'), 'utf8');
    metadata = installerRecord(load(manifestText));
    installerPath = path.join(options.releaseDir, metadata.name);
    let installer;
    try {
      installer = await readFile(installerPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // electron-builder emits the product name with spaces; public release assets
      // use the matching hyphenated name while retaining the same latest.yml URL.
      installerPath = path.join(options.releaseDir, `${productName}-${metadata.version}-Setup-x64.exe`);
      installer = await readFile(installerPath);
    }
    assert.equal(installer.length, metadata.size, 'Release installer size does not match latest.yml');
    assert.equal(sha512Base64(installer), metadata.sha512, 'Release installer SHA-512 does not match latest.yml');
    assertWindowsInstaller(installer, metadata.name);
  }

  const currentVersion = options.currentVersion ?? previousPatch(metadata.version);
  assert.ok(semver.lt(currentVersion, metadata.version),
    `Current version ${currentVersion} must be older than update ${metadata.version}`);

  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'line-agent-auto-update-'));
  const appRoot = path.join(temporaryRoot, 'test-app');
  const cacheDir = path.join(temporaryRoot, 'cache');
  const userDataDir = path.join(temporaryRoot, 'user-data');
  const isolatedConfigDir = path.join(temporaryRoot, 'resources');
  await Promise.all([appRoot, cacheDir, userDataDir, isolatedConfigDir].map((directory) => mkdir(directory, { recursive: true })));

  let server;
  let child;
  try {
    let config;
    if (options.github) {
      config = { provider: 'github', owner: repositoryOwner, repo: repositoryName,
        releaseType: 'release', updaterCacheDirName: packagedConfig.updaterCacheDirName };
    } else {
      server = createLocalFeed(manifestText, metadata.name, installerPath);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address();
      config = { provider: 'generic', url: `http://127.0.0.1:${port}/`,
        updaterCacheDirName: packagedConfig.updaterCacheDirName };
    }
    const appConfigPath = path.join(isolatedConfigDir, 'app-update.yml');
    await writeFile(appConfigPath, dump(config), 'utf8');
    await writeFile(path.join(appRoot, 'package.json'), JSON.stringify({ name: 'auto-update-smoke', main: 'main.cjs' }), 'utf8');
    await writeFile(path.join(appRoot, 'main.cjs'), electronHelper({
      appConfigPath, cacheDir, userDataDir, currentVersion,
      updaterEntryPath: updaterEntry, executorPath: path.join(path.dirname(updaterEntry), 'electronHttpExecutor.js'),
    }), 'utf8');

    for (const directory of ['roaming', 'local', 'program-data', 'temp']) {
      await mkdir(path.join(temporaryRoot, directory), { recursive: true });
    }
    const electronExecutable = require('electron');
    child = spawn(electronExecutable, [appRoot, '--disable-gpu', '--no-sandbox', `--user-data-dir=${userDataDir}`], {
      cwd: repositoryRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env,
        APPDATA: path.join(temporaryRoot, 'roaming'),
        LOCALAPPDATA: path.join(temporaryRoot, 'local'),
        PROGRAMDATA: path.join(temporaryRoot, 'program-data'),
        TEMP: path.join(temporaryRoot, 'temp'),
        TMP: path.join(temporaryRoot, 'temp'),
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    const exit = await waitForChild(child, 10 * 60 * 1000);
    assert.equal(exit.code, 0, `Electron NsisUpdater smoke failed.\n${stderr.slice(-6000)}`);
    const marker = stdout.split(/\r?\n/).find((line) => line.startsWith('AUTO_UPDATE_RESULT:'));
    assert.ok(marker, `Electron updater returned no result.\n${stderr.slice(-3000)}`);
    const result = JSON.parse(marker.slice('AUTO_UPDATE_RESULT:'.length));
    assert.equal(result.currentVersion, currentVersion);
    assert.equal(result.version, metadata.version);
    assert.equal(result.autoDownload, true);
    assert.equal(result.autoInstallOnAppQuit, false);
    assert.ok(Array.isArray(result.downloadedFiles) && result.downloadedFiles.length > 0, 'Updater returned no downloaded file');
    const downloadedPath = result.installerPath ?? result.downloadedFiles.find((file) => String(file).toLowerCase().endsWith('.exe'));
    assert.ok(downloadedPath, 'Updater did not return an installer path');
    assert.ok(path.resolve(downloadedPath).startsWith(path.resolve(cacheDir)), 'Downloaded installer escaped the isolated cache directory');
    const downloaded = await readFile(downloadedPath);
    const downloadedName = path.basename(downloadedPath);
    assert.equal(downloadedName, metadata.name, 'Downloaded installer filename differs from the published metadata');
    assert.equal(downloaded.length, metadata.size, 'Downloaded installer size differs from the published metadata');
    assert.equal(sha512Base64(downloaded), metadata.sha512, 'Downloaded installer SHA-512 differs from the published metadata');
    const bootstrapArchitecture = assertWindowsInstaller(downloaded, downloadedName);
    process.stdout.write(JSON.stringify({
      mode: options.github ? 'github' : 'loopback',
      config: configPath,
      source: sourceUrl ?? path.join(options.releaseDir, 'latest.yml'),
      currentVersion,
      updateVersion: metadata.version,
      installer: downloadedName,
      bytes: downloaded.length,
      sha512: metadata.sha512,
      installerVerified: `NSIS bootstrap PE ${bootstrapArchitecture} and NSIS signature marker`,
      installed: false,
    }, null, 2) + '\n');
  } finally {
    if (child && child.exitCode === null) child.kill();
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

run().catch((error) => {
  process.stderr.write(`Auto-update smoke failed: ${error.stack || error.message || error}\n`);
  process.exitCode = 1;
});
