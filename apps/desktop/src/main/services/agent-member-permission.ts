import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CHAT_ATTACHMENTS_FOLDER_NAME, type AgentExecutionLevel, type EffectivePermissions, type WritePathEvidence } from '@line-agent/contracts';

/** The current permissions of a member job, read again for every permission request. */
export interface MemberToolState {
  permissions: Pick<EffectivePermissions, 'chat_folder.read' | 'chat_folder.write' | 'agent.local_tools'>;
  level: AgentExecutionLevel;
  webTools: boolean;
  /** Project folders the member may read, with the write flag. Linked group folders are listed as read-only. */
  folders: Array<{ path: string; writable: boolean }>;
  /** Names of the enabled extra MCP servers bound to the job's chat. A tool `mcp__<name>__...` of one of them is allowed. */
  extensionServers: string[];
  /** Free-mode job: any real path equal to or inside `<chat folder>\附件` is refused for read and write. */
  chatAttachmentsBlocked?: boolean;
}

export type MemberDecision = { allow: true } | { allow: false };

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const INTERNAL_MCP_PREFIX = 'mcp__linejs__';
/** Files that a member may never change in the top of the chat folder (`.claude` anywhere and `rules/` are checked in the function). */
const PROTECTED_FILES = new Set(['agents.md', 'claude.md']);

/**
 * The one list of protected paths inside a chat folder, given as the path segments below the folder: AGENTS.md and CLAUDE.md at the top,
 * everything under rules/ (top), and `.claude` or `.codex` at any depth. The write tools and delete_files both use it.
 */
export function isProtectedChatFolderPath(segments: readonly string[]): boolean {
  const lower = segments.map((part) => part.toLowerCase());
  return lower.includes('.claude') || lower.includes('.codex') || lower[0] === 'rules' || (lower.length === 1 && PROTECTED_FILES.has(lower[0]!));
}

type Evidence =(target: string, root: string) => Promise<WritePathEvidence | null>;

const norm = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);
function inside(target: string, root: string): string[] | null {
  const rel = relative(norm(root), norm(target));
  if (rel === '') return [];
  if (rel.startsWith('..') || isAbsolute(rel)) return null;
  return rel.split(sep);
}

/** True when a glob pattern is an absolute path (POSIX, drive, UNC) or has a `..` segment. */
const escapesBase = (pattern: string): boolean => isAbsolute(pattern) || /^[a-zA-Z]:/.test(pattern) || /^[\\/]/.test(pattern)
  || pattern.split(/[\\/]/).includes('..');

/** Path field of a built-in file tool, or undefined when the input has none. */
function targetOf(tool: string, input: Record<string, unknown>): string | undefined | null {
  const field = tool === 'NotebookEdit' ? 'notebook_path' : WRITE_TOOLS.has(tool) ? 'file_path' : undefined;
  const value = field ? input[field] : (input.file_path ?? input.path);
  if (value === undefined) return undefined;
  return typeof value === 'string' && value.trim() ? value : null;
}

/**
 * The answer of the app to one permission request of a member job (no card, no wait). Read and write tools are allowed only for a real
 * path (links resolved) inside the chat folder with the matching permission, or inside a project folder the member may use.
 */
export async function decideMemberToolUse(state: MemberToolState, chatFolder: string, tool: string, input: Record<string, unknown>,
  resolveEvidence: Evidence): Promise<MemberDecision> {
  const deny: MemberDecision = { allow: false };
  const allow: MemberDecision = { allow: true };
  if (tool.startsWith(INTERNAL_MCP_PREFIX)) return allow;
  // An extra MCP server bound to this chat: the tool name is `mcp__<server>__<tool>` (or exactly `mcp__<server>`).
  if (tool.startsWith('mcp__')) {
    // The server name is the text up to the first `__`. A bound name that contains `__` never matches (fail closed).
    const rest = tool.slice('mcp__'.length);
    const separator = rest.indexOf('__');
    const server = separator < 0 ? rest : rest.slice(0, separator);
    return state.extensionServers.includes(server) ? allow : deny;
  }
  if (tool === 'WebFetch' || tool === 'WebSearch') return state.webTools ? allow : deny;
  if (tool === 'Bash') {
    // A blocked chat attachment folder (free mode): command parsing cannot prove that a command stays out of 附件, so every Bash call is denied.
    // Such a job reads files only with the Read, Glob and Grep tools (their deny rules cover 附件) and the MCP tools.
    if (state.chatAttachmentsBlocked) return deny;
    if (state.permissions['agent.local_tools'] === 'ALLOW' && state.level !== 'read_only') return allow;
    return await simpleReadAllowed(state, chatFolder, input, resolveEvidence) ? allow : deny;
  }
  // The Codex file edit tool: its patch text names every file it changes.
  if (tool === 'apply_patch') {
    if (state.level === 'read_only' || typeof input.command !== 'string') return deny;
    const files = patchFiles(input.command);
    if (files.length === 0) return deny;
    for (const file of files) {
      if (!await pathAllowed(state, chatFolder, resolve(chatFolder, file), 'write', resolveEvidence)) return deny;
    }
    return allow;
  }
  const isRead = READ_TOOLS.has(tool);
  const isWrite = WRITE_TOOLS.has(tool);
  if (!isRead && !isWrite) return deny;
  if (isWrite && state.level === 'read_only') return deny;
  // A search pattern must stay below its base folder: no absolute pattern and no `..` segment.
  const pattern = tool === 'Glob' ? input.pattern : tool === 'Grep' ? input.glob : undefined;
  if (pattern !== undefined && (typeof pattern !== 'string' || escapesBase(pattern))) return deny;
  const given = targetOf(tool, input);
  if (given === null) return deny;
  // No path (Glob, Grep) means the chat folder. A relative path is relative to the chat folder.
  const requested = given === undefined ? chatFolder : isAbsolute(given) ? given : resolve(chatFolder, given);
  return await pathAllowed(state, chatFolder, requested, isRead ? 'read' : 'write', resolveEvidence) ? allow : deny;
}

/** True when the real path (links resolved) may be read or written: the chat folder with the matching permission, or a project folder. */
async function pathAllowed(state: MemberToolState, chatFolder: string, requested: string, kind: 'read' | 'write', resolveEvidence: Evidence): Promise<boolean> {
  const evidence = await resolveEvidence(requested, chatFolder);
  if (!evidence) return false;
  const chatSegments = inside(evidence.resolvedTarget, evidence.resolvedWorkspaceRoot);
  if (chatSegments) {
    // Same case rule as `inside` (`norm`): the first segment below the real chat folder.
    if (state.chatAttachmentsBlocked && chatSegments[0] === norm(CHAT_ATTACHMENTS_FOLDER_NAME)) return false;
    if (kind === 'read') return state.permissions['chat_folder.read'] === 'ALLOW';
    if (state.permissions['chat_folder.write'] !== 'ALLOW') return false;
    return !isProtectedChatFolderPath(chatSegments);
  }
  for (const folder of state.folders) {
    const folderEvidence = await resolveEvidence(join(evidence.resolvedTarget), folder.path);
    if (!folderEvidence || !inside(folderEvidence.resolvedTarget, folderEvidence.resolvedWorkspaceRoot)) continue;
    if (kind === 'read' || folder.writable) return true;
  }
  return false;
}

/** The file paths named by the header lines of an apply_patch text (Add, Update, Delete, Move to). Header lines are matched after trimming. */
function patchFiles(patch: string): string[] {
  const files: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/.exec(line.trim());
    if (match) files.push(match[1]!);
  }
  return files;
}

const READ_COMMANDS = new Set(['get-content', 'gc', 'cat', 'type', 'get-childitem', 'gci', 'ls', 'dir', 'select-string', 'rg', 'findstr', 'test-path']);
/** Characters that start another command, a redirection, a grouping or an expansion when they are not inside quotes. */
const UNQUOTED_FORBIDDEN = /[|;&<>(){},@%]/;
/** A flag of a read command that runs another program or reads a file that the path check cannot see. */
const FORBIDDEN_FLAG = /^--?(?:pre|pre-glob|hostname-bin|search-zip|z)$/i;

/** Splits a command line into tokens. Returns null when a quote is not closed or a token mixes quoted and unquoted text. */
function tokenize(command: string): Array<{ text: string; quoted: boolean }> | null {
  const tokens: Array<{ text: string; quoted: boolean }> = [];
  let index = 0;
  const space = (char: string | undefined) => char === undefined || /\s/.test(char);
  while (index < command.length) {
    const char = command[index]!;
    if (/\s/.test(char)) { index += 1; continue; }
    if (char === '\'' || char === '"') {
      const end = command.indexOf(char, index + 1);
      if (end < 0 || !space(command[end + 1])) return null;
      tokens.push({ text: command.slice(index + 1, end), quoted: true });
      index = end + 1;
      continue;
    }
    let end = index;
    while (end < command.length && !/\s/.test(command[end]!)) end += 1;
    const text = command.slice(index, end);
    if (text.includes('\'') || text.includes('"') || UNQUOTED_FORBIDDEN.test(text)) return null;
    tokens.push({ text, quoted: false });
    index = end;
  }
  return tokens;
}

/**
 * A shell command of a member without local tools: one simple read command (no pipe, chain, redirection, expansion or grouping) whose
 * path arguments all pass the read check. No path argument means the working folder (the chat folder, or the `workdir` of the call).
 */
async function simpleReadAllowed(state: MemberToolState, chatFolder: string, input: Record<string, unknown>, resolveEvidence: Evidence): Promise<boolean> {
  const command = input.command;
  if (typeof command !== 'string' || /[`$\r\n]/.test(command)) return false;
  const workdir = input.workdir;
  if (workdir !== undefined && (typeof workdir !== 'string' || !workdir.trim())) return false;
  const base = typeof workdir === 'string' ? resolve(chatFolder, workdir) : chatFolder;
  const tokens = tokenize(command);
  const name = tokens?.[0];
  if (!tokens || !name || name.quoted || !READ_COMMANDS.has(name.text.toLowerCase())) return false;
  const isFindstr = name.text.toLowerCase() === 'findstr';
  const paths: string[] = [];
  for (const token of tokens.slice(1)) {
    const text = token.text;
    const flag = !token.quoted && (text.startsWith('-') || (isFindstr && text.startsWith('/')));
    if (flag) {
      // A value attached to a flag (`-Path:x`, `--file=x`) hides a path. A findstr switch is `/X` or `/C:text`.
      if (isFindstr && text.startsWith('/')) { if (!/^\/(?:[A-Za-z]|[Cc]:.*)$/.test(text) || /^\/[FfGgDd]/.test(text)) return false; continue; }
      if (/[:=]/.test(text) || FORBIDDEN_FLAG.test(text)) return false;
      continue;
    }
    // A provider path (`env:NAME`, `HKLM:\x`) is not a file. Only a drive prefix may contain a colon.
    // A leading `~` is the home folder of the shell.
    if (text.startsWith('~') || /:/.test(text.replace(/^[A-Za-z]:(?=[\\/])/, ''))) return false;
    // A wildcard may stand only in the last segment, so that it cannot expand through a link.
    const segments = text.split(/[\\/]+/);
    if (segments.slice(0, -1).some((segment) => /[*?[]/.test(segment))) return false;
    const last = segments.at(-1) ?? '';
    paths.push(/[*?[]/.test(last) ? (isAbsolute(text) ? text : resolve(base, text)).slice(0, -last.length) || base : text);
  }
  const targets = paths.length === 0 ? [base] : paths.map((path) => isAbsolute(path) ? path : resolve(base, path));
  for (const target of targets) {
    if (!await pathAllowed(state, chatFolder, target, 'read', resolveEvidence)) return false;
  }
  return true;
}
