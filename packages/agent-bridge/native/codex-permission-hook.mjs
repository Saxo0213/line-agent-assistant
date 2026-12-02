// PreToolUse hook of a Codex member job (approval mode `policy`).
// Codex starts this script before each tool call and gives the call as JSON on stdin.
// The script asks the internal MCP tool `request_permission` of the app. The app answers from the current permissions of the member.
// Usage: node codex-permission-hook.mjs <MCP endpoint URL>. The bearer token comes from LINEJS_INTERNAL_MCP_TOKEN.
// Any error (no token, network error, bad answer, timeout) is a deny.
import { pathToFileURL } from 'node:url';

export const DENY_REASON = 'The asker has no permission for this.';
export const TOKEN_ENV = 'LINEJS_INTERNAL_MCP_TOKEN';
export const REQUEST_TIMEOUT_MS = 30_000;
/** The MCP endpoint refuses a body above 64 KiB. */
const MAX_BODY_BYTES = 60 * 1024;

/** The `tool_input` that goes to the app. The app needs only the file names of a patch, so a patch keeps only its header lines. */
export function permissionInput(toolName, toolInput) {
  if (toolName !== 'apply_patch' || typeof toolInput?.command !== 'string') return toolInput;
  const kept = toolInput.command.split(/\r?\n/).filter((line) => /^\*\*\* /.test(line.trim()));
  return { ...toolInput, command: kept.join('\n') };
}

/** The deny output that Codex reads on stdout. */
export function denyOutput(reason = DENY_REASON) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
}

/**
 * Asks the app. Returns `{ allow: true }` only for an explicit allow answer. Every other result is `{ allow: false, reason }`.
 * `fetchImpl` and `timeoutMs` are for tests.
 */
export async function decide(hook, { endpoint, token, fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT_MS }) {
  const deny = { allow: false, reason: DENY_REASON };
  try {
    if (!endpoint || !token) return deny;
    if (!hook || typeof hook.tool_name !== 'string' || !hook.tool_name) return deny;
    const toolInput = hook.tool_input && typeof hook.tool_input === 'object' && !Array.isArray(hook.tool_input) ? hook.tool_input : {};
    const args = { tool_name: hook.tool_name, input: permissionInput(hook.tool_name, toolInput) };
    if (typeof hook.tool_use_id === 'string') args.tool_use_id = hook.tool_use_id;
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'request_permission', arguments: args } });
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) return deny;
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return deny;
    const message = await response.json();
    const text = message?.result?.content?.[0]?.text;
    if (message?.result?.isError === true || typeof text !== 'string') return deny;
    const answer = JSON.parse(text);
    return answer?.behavior === 'allow' ? { allow: true } : { allow: false, reason: typeof answer?.message === 'string' && answer.message ? answer.message : DENY_REASON };
  } catch {
    return deny;
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  let result = { allow: false, reason: DENY_REASON };
  try {
    const hook = JSON.parse(await readStdin());
    // The app configures this hook for PreToolUse only. Any other event is not a tool call.
    result = hook?.hook_event_name === 'PreToolUse'
      ? await decide(hook, { endpoint: process.argv[2], token: process.env[TOKEN_ENV] })
      : { allow: true };
  } catch { /* A bad hook input stays a deny. */ }
  // An allow prints an empty JSON object: Codex lets the call continue, and the wrapper command can tell it from a script that did not run.
  process.stdout.write(result.allow ? '{}' : denyOutput(result.reason));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
