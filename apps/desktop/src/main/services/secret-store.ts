import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isLinejsTransport, LineTransportKindSchema, resolveLineTransport, type LineTransportKind, type LineWorkerEvent } from '@line-agent/contracts';

export type WorkerSecrets = Extract<LineWorkerEvent, { type: 'secretRotation' }>['secrets'];

/**
 * Secrets are stored for each pair of account and transport.
 * DESKTOPWIN keeps the original file `<account>.bin`, so existing installations read the same file.
 * Every other device uses `<account>.<device in lower case>.bin` (for example `.chromeos.bin`, `.desktopmac.bin`).
 * The file of an inactive device stays on disk and is not changed.
 */
function secretFileName(accountId: string, transport: LineTransportKind): string {
  return transport === 'DESKTOPWIN' ? `${accountId}.bin` : `${accountId}.${transport.toLowerCase()}.bin`;
}

/** A CHROMEOS e2eeStorage snapshot has the tag `transport: "CHROMEOS-3.7.2"`. A DESKTOPWIN (linejs) storage never has it. */
function hasChromeSnapshotTag(secrets: WorkerSecrets): boolean {
  const storage = secrets.e2eeStorage;
  return typeof storage === 'object' && storage !== null && !Array.isArray(storage)
    && typeof (storage as Record<string, unknown>).transport === 'string'
    && ((storage as Record<string, unknown>).transport as string).startsWith('CHROMEOS');
}

export interface SecretBackend {
  protect(plain: Uint8Array): Promise<Uint8Array>;
  unprotect(cipher: Uint8Array): Promise<Uint8Array>;
}

type RotationJob = { workerInstanceId: string; loginAttemptId: string; transport: LineTransportKind; secrets: WorkerSecrets;
  resolve(value: boolean): void; reject(error: unknown): void };

async function runDpapi(operation: 'Protect' | 'Unprotect', data: Uint8Array): Promise<Uint8Array> {
  if (process.platform !== 'win32') throw new Error('DPAPI secret backend is Windows-only');
  const script = `Add-Type -AssemblyName System.Security; $inputValue=[Console]::In.ReadToEnd(); $bytes=[Convert]::FromBase64String($inputValue); $output=[System.Security.Cryptography.ProtectedData]::${operation}($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($output))`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const output: Buffer[] = []; const errors: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) { reject(new Error(`DPAPI operation failed: ${Buffer.concat(errors).toString('utf8').slice(0, 200)}`)); return; }
      try { resolve(Buffer.from(Buffer.concat(output).toString('utf8').trim(), 'base64')); }
      catch (error) { reject(error); }
    });
    child.stdin.end(Buffer.from(data).toString('base64'));
  });
}

export class DpapiUserSecretBackend implements SecretBackend {
  protect(plain: Uint8Array): Promise<Uint8Array> { return runDpapi('Protect', plain); }
  unprotect(cipher: Uint8Array): Promise<Uint8Array> { return runDpapi('Unprotect', cipher); }
}

export class SecretStore {
  private readonly attempts = new Map<string, { workerInstanceId: string; loginAttemptId: string; transport: LineTransportKind }>();
  private readonly rotationLanes = new Map<string, Promise<void>>();
  private readonly pendingRotations = new Map<string, RotationJob>();
  private roomActivationKey: Promise<Buffer> | undefined;
  constructor(private readonly root: string, private readonly backend: SecretBackend = new DpapiUserSecretBackend()) {}

  /** `transport` selects the secret file for the rotations of this attempt. */
  beginLogin(accountId: string, workerInstanceId: string, loginAttemptId: string, transport?: LineTransportKind): void {
    this.validAccount(accountId);
    this.attempts.set(accountId, { workerInstanceId, loginAttemptId, transport: resolveLineTransport(transport) });
  }

  async closeLogin(accountId: string, workerInstanceId: string, loginAttemptId: string): Promise<void> {
    this.validAccount(accountId);
    const active = this.attempts.get(accountId);
    if (active?.workerInstanceId !== workerInstanceId || active.loginAttemptId !== loginAttemptId) return;
    this.attempts.delete(accountId);
    this.pendingRotations.get(accountId)?.resolve(false);
    this.pendingRotations.delete(accountId);
  }

  async saveRotation(accountId: string, workerInstanceId: string, loginAttemptId: string, secrets: WorkerSecrets): Promise<boolean> {
    this.validAccount(accountId);
    const expected = this.attempts.get(accountId);
    if (expected?.workerInstanceId !== workerInstanceId || expected.loginAttemptId !== loginAttemptId) return false;
    return await new Promise<boolean>((resolve, reject) => {
      this.pendingRotations.get(accountId)?.resolve(false);
      this.pendingRotations.set(accountId, { workerInstanceId, loginAttemptId, transport: expected.transport,
        secrets: structuredClone(secrets), resolve, reject });
      if (!this.rotationLanes.has(accountId)) {
        const lane = Promise.resolve().then(() => this.drainRotations(accountId));
        this.rotationLanes.set(accountId, lane);
        void lane.finally(() => { if (this.rotationLanes.get(accountId) === lane) this.rotationLanes.delete(accountId); });
      }
    });
  }

  private async drainRotations(accountId: string): Promise<void> {
    const folder = join(this.root, 'secrets');
    await mkdir(folder, { recursive: true });
    while (this.pendingRotations.has(accountId)) {
      const job = this.pendingRotations.get(accountId)!;
      this.pendingRotations.delete(accountId);
      const current = () => {
        const active = this.attempts.get(accountId);
        return active?.workerInstanceId === job.workerInstanceId && active.loginAttemptId === job.loginAttemptId;
      };
      try {
        if (!current() || this.pendingRotations.has(accountId)) { job.resolve(false); continue; }
        const cipher = await this.backend.protect(Buffer.from(JSON.stringify(job.secrets), 'utf8'));
        if (!current() || this.pendingRotations.has(accountId)) { job.resolve(false); continue; }
        const temporary = join(folder, `${accountId}.${randomUUID()}.tmp`);
        try {
          await writeFile(temporary, cipher, { mode: 0o600, flag: 'wx' });
          if (!current() || this.pendingRotations.has(accountId)) { job.resolve(false); continue; }
          await rename(temporary, join(folder, secretFileName(accountId, job.transport)));
          // A saved login makes its transport the active one. A QR login with another method switches the account to that method here.
          // A failed or cancelled login never reaches this line, so the marker keeps the old method.
          if (await this.getTransport(accountId) !== job.transport) await this.setTransport(accountId, job.transport);
          job.resolve(true);
        } finally { await rm(temporary, { force: true }); }
      } catch (error) { job.reject(error); }
    }
  }

  /**
   * Active transport of the account. It is stored in a marker file `<account>.transport` in the secrets directory.
   * If the marker is absent or not valid, the transport is DESKTOPWIN. The database does not hold this value.
   */
  async getTransport(accountId: string): Promise<LineTransportKind> {
    this.validAccount(accountId);
    try {
      const text = (await readFile(join(this.root, 'secrets', `${accountId}.transport`), 'utf8')).trim();
      const parsed = LineTransportKindSchema.safeParse(text);
      return parsed.success ? parsed.data : 'DESKTOPWIN';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'DESKTOPWIN';
      throw error;
    }
  }

  /** Set the active transport. DESKTOPWIN removes the marker file. Any other device writes its name through a temporary file. */
  async setTransport(accountId: string, transport: LineTransportKind): Promise<void> {
    this.validAccount(accountId);
    const folder = join(this.root, 'secrets');
    const target = join(folder, `${accountId}.transport`);
    if (transport === 'DESKTOPWIN') { await rm(target, { force: true }); return; }
    await mkdir(folder, { recursive: true });
    const temporary = join(folder, `${accountId}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, transport, { mode: 0o600, flag: 'wx' });
      await rename(temporary, target);
    } finally { await rm(temporary, { force: true }); }
  }

  /** Load the secrets of one transport (default DESKTOPWIN). The function never returns a snapshot of the other transport. */
  async load(accountId: string, transport?: LineTransportKind): Promise<WorkerSecrets | null> {
    this.validAccount(accountId);
    const kind = resolveLineTransport(transport);
    let cipher: Buffer;
    try { cipher = await readFile(join(this.root, 'secrets', secretFileName(accountId, kind))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    const plain = await this.backend.unprotect(cipher);
    const secrets = JSON.parse(Buffer.from(plain).toString('utf8')) as WorkerSecrets;
    if (isLinejsTransport(kind) && hasChromeSnapshotTag(secrets)) return null;
    if (kind === 'CHROMEOS' && secrets.e2eeStorage !== null && !hasChromeSnapshotTag(secrets)) return null;
    return secrets;
  }

  loadOrCreateRoomActivationDigestKey(): Promise<Buffer> {
    return this.roomActivationKey ??= this.readOrCreateRoomActivationDigestKey();
  }

  private async readOrCreateRoomActivationDigestKey(): Promise<Buffer> {
    const folder = join(this.root, 'secrets');
    const path = join(folder, 'room-activation-key.bin');
    await mkdir(folder, { recursive: true });
    const decode = async (cipher: Buffer): Promise<Buffer> => {
      const key = Buffer.from(await this.backend.unprotect(cipher));
      if (key.length !== 32) throw new Error('Stored room activation digest key is invalid');
      return key;
    };
    try { return await decode(await readFile(path)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const key = randomBytes(32);
    const cipher = Buffer.from(await this.backend.protect(key));
    try {
      await writeFile(path, cipher, { mode: 0o600, flag: 'wx' });
      return key;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return decode(await readFile(path));
    }
  }

  /**
   * Remove stored secrets and cancel the pending attempt of the account.
   * With a transport, the function removes only the file of that transport. The other transport keeps its stored session.
   * Without a transport, it removes the files of all transports (account replacement).
   */
  async clear(accountId: string, transport?: LineTransportKind): Promise<void> {
    this.validAccount(accountId);
    this.attempts.delete(accountId);
    this.pendingRotations.get(accountId)?.resolve(false);
    this.pendingRotations.delete(accountId);
    await (this.rotationLanes.get(accountId) ?? Promise.resolve());
    const kinds: LineTransportKind[] = transport === undefined ? [...LineTransportKindSchema.options] : [transport];
    for (const kind of kinds) await rm(join(this.root, 'secrets', secretFileName(accountId, kind)), { force: true });
  }

  /** Named secrets (one DPAPI-protected file each, `named-<name>.bin`). The name is a fixed code constant, never user input. */
  async loadNamed(name: string): Promise<string | null> {
    const path = this.namedPath(name);
    let cipher: Buffer;
    try { cipher = await readFile(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    return Buffer.from(await this.backend.unprotect(cipher)).toString('utf8');
  }

  async saveNamed(name: string, value: string): Promise<void> {
    const path = this.namedPath(name);
    const folder = join(this.root, 'secrets');
    await mkdir(folder, { recursive: true });
    const cipher = Buffer.from(await this.backend.protect(Buffer.from(value, 'utf8')));
    const temporary = join(folder, `named.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, cipher, { mode: 0o600, flag: 'wx' });
      await rename(temporary, path);
    } finally { await rm(temporary, { force: true }); }
  }

  async clearNamed(name: string): Promise<void> {
    await rm(this.namedPath(name), { force: true });
  }

  private namedPath(name: string): string {
    if (!/^[a-z0-9-]{1,64}$/.test(name)) throw new Error('Invalid secret name');
    return join(this.root, 'secrets', `named-${name}.bin`);
  }

  private validAccount(accountId: string): void {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(accountId)) throw new Error('Invalid account identity');
  }
}
