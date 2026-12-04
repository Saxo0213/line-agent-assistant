import path from 'node:path';

export function resolveWorkerEntry(packaged: boolean, mainDir: string, resourcesPath: string): string {
  return packaged
    ? path.join(resourcesPath, 'line-worker', 'process-entry.js')
    : path.resolve(mainDir, '../../../packages/line-worker/dist/process-entry.js');
}

export function resolveDatabaseMigrations(packaged: boolean, mainDir: string, resourcesPath: string): string {
  return packaged ? path.join(resourcesPath, 'database', 'migrations') : path.resolve(mainDir, '../../../packages/database/migrations');
}

export function resolveJobHost(packaged: boolean, mainDir: string, resourcesPath: string): string {
  return packaged ? path.join(resourcesPath, 'native', 'JobHost.exe') : path.resolve(mainDir, '../../../packages/agent-bridge/dist/native/JobHost.exe');
}

/** The PreToolUse hook script of Codex member jobs. It sits next to the job host. */
export function resolveCodexPermissionHook(packaged: boolean, mainDir: string, resourcesPath: string): string {
  return path.join(path.dirname(resolveJobHost(packaged, mainDir, resourcesPath)), 'codex-permission-hook.mjs');
}

/** The PreToolUse hook script of Claude LINE jobs. It sits next to the job host. */
export function resolveClaudeToolHook(packaged: boolean, mainDir: string, resourcesPath: string): string {
  return path.join(path.dirname(resolveJobHost(packaged, mainDir, resourcesPath)), 'claude-tool-hook.mjs');
}

/**
 * The worker thread of the local memory embedder. Packaged: a staged copy next to its own node_modules (onnxruntime-node), outside the asar
 * archive, because a native module cannot load from inside it. Development: the bundle in dist, which finds the repository node_modules.
 */
export function resolveMemoryEmbedderWorker(packaged: boolean, mainDir: string, resourcesPath: string): string {
  return packaged ? path.join(resourcesPath, 'memory-embedder', 'worker.mjs') : path.join(mainDir, 'memory-embedder-worker.mjs');
}

export function resolveSkillsDirectory(packaged: boolean, mainDir: string, resourcesPath: string): string {
  return packaged ? path.join(resourcesPath, 'skills') : path.resolve(mainDir, '../../../skills');
}
