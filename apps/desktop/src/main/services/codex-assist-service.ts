import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { CODEX_ASSIST_LIMITS } from '@line-agent/contracts';

/** The most bytes of one input file. */
export const CODEX_ASSIST_MAX_INPUT_BYTES = 50 * 1024 * 1024;
/** The most result files that one answer lists. */
export const CODEX_ASSIST_MAX_OUTPUT_FILES = 50;
/** The most characters of the Codex text in one answer. */
export const CODEX_ASSIST_MAX_TEXT_CHARS = 8_000;
/** The folder of all assist runs, inside the Agent workspace. */
export const CODEX_ASSIST_FOLDER = 'codex-assist';

export type CodexAssistErrorCode = 'codex_unavailable' | 'codex_not_signed_in' | 'codex_timeout' | 'codex_failed' | 'invalid_file';
/** A failed assist request. The code is the real reason; the message never has the request text. */
export class CodexAssistError extends Error {
  constructor(readonly code: CodexAssistErrorCode, message: string) { super(message); this.name = 'CodexAssistError'; }
}

export interface CodexAssistInput {
  request: string;
  /** Paths relative to the Agent workspace. */
  workspaceFiles?: readonly string[] | undefined;
  timeoutMinutes?: number | undefined;
  /** The Agent workspace of the calling job. Absent: the configured Agent workspace. */
  workspacePath?: string | null | undefined;
}
export interface CodexAssistResult {
  text: string;
  /** Path of the work folder, relative to the Agent workspace, with forward slashes. */
  folder: string;
  /** Result files, relative to the Agent workspace, with forward slashes. */
  files: string[];
}
export interface CodexAssistServiceOptions {
  /** One Codex turn (the bridge `assist`). It rejects with an error that has `code`: unavailable, not_signed_in, timeout or failed. */
  assist: (request: { prompt: string; workspacePath: string; timeoutMs: number; account?: { id: string; kind: 'system' | 'managed' } }) =>
    Promise<{ text: string; threadId: string; generatedImages: string[] }>;
  /** The effective default Codex account source. */
  account: () => Promise<{ id: string; kind: 'system' | 'managed' }>;
  /** The configured Agent workspace. */
  workspacePath: () => Promise<string | null>;
  now?: () => Date;
  randomHex?: () => string;
}

const ASSIST_FAILURE_CODES: Readonly<Record<string, CodexAssistErrorCode>> = {
  unavailable: 'codex_unavailable', not_signed_in: 'codex_not_signed_in', timeout: 'codex_timeout', failed: 'codex_failed',
};
const ASSIST_FAILURE_MESSAGES: Readonly<Record<CodexAssistErrorCode, string>> = {
  codex_unavailable: 'The Codex CLI is not available.', codex_not_signed_in: 'The Codex CLI account is not signed in.',
  codex_timeout: 'The Codex work took too long.', codex_failed: 'The Codex work failed.', invalid_file: 'A workspace file cannot be used.',
};

const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
const stamp = (date: Date): string =>
  `${pad(date.getFullYear(), 4)}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
const isInside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
};
const toWorkspacePath = (root: string, target: string): string => path.relative(root, target).split(path.sep).join('/');

/** Runs the work that an Agent gives to the Codex CLI, one request at a time. */
export class CodexAssistService {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: CodexAssistServiceOptions) {}

  run(input: CodexAssistInput): Promise<CodexAssistResult> {
    const turn = this.tail.then(() => this.execute(input));
    this.tail = turn.catch(() => undefined);
    return turn;
  }

  private async execute(input: CodexAssistInput): Promise<CodexAssistResult> {
    const configured = input.workspacePath ?? await this.options.workspacePath().catch(() => null);
    if (!configured) throw new CodexAssistError('codex_failed', 'The Agent workspace is not available.');
    let root: string;
    try { root = await realpath(configured); } catch { throw new CodexAssistError('codex_failed', 'The Agent workspace is not available.'); }

    const files = input.workspaceFiles ?? [];
    if (files.length > CODEX_ASSIST_LIMITS.files) throw new CodexAssistError('invalid_file', `Use at most ${CODEX_ASSIST_LIMITS.files} workspace files.`);
    const sources: Array<{ real: string; name: string }> = [];
    const names = new Set<string>();
    for (const relative of files) {
      let real: string;
      try {
        real = await realpath(path.resolve(root, relative));
        const facts = await stat(real);
        if (!isInside(root, real) || !facts.isFile() || facts.size > CODEX_ASSIST_MAX_INPUT_BYTES) throw new Error('rejected');
      } catch { throw new CodexAssistError('invalid_file', `The workspace file "${relative.slice(0, 200)}" is missing, outside the workspace, not a regular file or larger than 50 MB.`); }
      let name = path.basename(real);
      if (names.has(name.toLowerCase())) name = `${sources.length + 1}-${name}`;
      names.add(name.toLowerCase());
      sources.push({ real, name });
    }

    const folder = path.join(root, CODEX_ASSIST_FOLDER, `${stamp(this.options.now?.() ?? new Date())}-${this.options.randomHex?.() ?? randomBytes(3).toString('hex')}`);
    const inputs = path.join(folder, 'inputs');
    const outputs = path.join(folder, 'outputs');
    try {
      await mkdir(inputs, { recursive: true });
      await mkdir(outputs, { recursive: true });
      for (const source of sources) await copyFile(source.real, path.join(inputs, source.name));
    } catch { throw new CodexAssistError('codex_failed', 'The work folder could not be prepared.'); }

    const prompt = [
      input.request,
      ...(sources.length > 0 ? [`Input files in the folder \`inputs/\`: ${sources.map((source) => source.name).join(', ')}`] : []),
      'Write every result file into the folder `outputs/`. Reply with a short summary of the result.',
    ].join('\n');

    let account: { id: string; kind: 'system' | 'managed' } | undefined;
    try { account = await this.options.account(); } catch { account = undefined; }
    let outcome: Awaited<ReturnType<CodexAssistServiceOptions['assist']>>;
    try {
      outcome = await this.options.assist({ prompt, workspacePath: folder,
        timeoutMs: (input.timeoutMinutes ?? CODEX_ASSIST_LIMITS.defaultMinutes) * 60_000, ...(account ? { account } : {}) });
    } catch (error) {
      const failure = error instanceof CodexAssistError ? error.code
        : ASSIST_FAILURE_CODES[String((error as { code?: unknown } | null)?.code)] ?? 'codex_failed';
      throw new CodexAssistError(failure, ASSIST_FAILURE_MESSAGES[failure]);
    }

    // A copy of each generated image goes into outputs/. A name that exists gets a number in front.
    const used = new Set((await readdir(outputs).catch(() => [] as string[])).map((name) => name.toLowerCase()));
    for (const image of outcome.generatedImages) {
      let name = path.basename(image);
      for (let attempt = 2; used.has(name.toLowerCase()); attempt += 1) name = `${attempt}-${path.basename(image)}`;
      try { await copyFile(image, path.join(outputs, name)); used.add(name.toLowerCase()); } catch { /* an image that cannot be copied is left out */ }
    }

    const listed: string[] = [];
    const walk = async (directory: string): Promise<void> => {
      const entries = (await readdir(directory, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (listed.length >= CODEX_ASSIST_MAX_OUTPUT_FILES) return;
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile()) listed.push(toWorkspacePath(root, full));
      }
    };
    await walk(outputs);

    return { text: outcome.text.slice(0, CODEX_ASSIST_MAX_TEXT_CHARS), folder: toWorkspacePath(root, folder), files: listed };
  }
}
