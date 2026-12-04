// PreToolUse hook of a Claude LINE job. Claude starts this script before each Bash, Glob, Grep and Read call (and each Agent call in a direct chat)
// and gives the call as JSON on stdin.
// Usage: node claude-tool-hook.mjs <mode>. Mode `line` (group chat and room) checks the line rule for Bash, Glob, Grep and Read.
// Mode `line-direct` (direct chat) refuses Bash, Glob and Grep for the main Agent and checks the line rule for Read and Agent.
// Any other mode allows every call.
// A call inside a subagent (`agent_id` in the hook input) is always allowed.
// An allow prints nothing. Any error is an allow: this script never blocks a job by its own failure.
// To add a rule, add one function to RULES. A rule returns a deny reason, or undefined to allow.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const LINE_REASON = 'Before this tool, write one short line to the person, then call the tool again. Write the line in the language of the person and say what you will do for the person. Do not write tool names, file paths or internal steps.';
/** Size of the transcript tail that the line rule reads. */
export const TAIL_BYTES = 512 * 1024;
/** Direct chat: the main Agent runs these through the `Agent` tool with `run_in_background: true`. */
export const AGENT_REASON = 'Do not run this tool yourself. Run this work through the Agent tool with run_in_background set to true. Write one short line to the person about what you will do for the person, then call the Agent tool. After the Agent call, tell the person in one short line what you started, and end the run. You get the result in a new turn.';
/** Direct chat: the main Agent starts a subagent only in the background. */
export const BACKGROUND_REASON = 'Call the Agent tool with run_in_background set to true. Then tell the person in one short line what you started, and end the run. You get the result in a new turn.';
/** The tools that the line rule checks, for each mode. */
const LINE_TOOLS = new Set(['Bash', 'Glob', 'Grep', 'Read']);
const DIRECT_LINE_TOOLS = new Set(['Read', 'Agent']);
/** The tools that the main Agent of a direct chat must not call. */
const DIRECT_REFUSED_TOOLS = new Set(['Bash', 'Glob', 'Grep']);

/** The deny output that Claude reads on stdout. */
export function denyOutput(reason) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
}

/** The last `tail` bytes of a file as lines. The first line may be cut, so it is dropped when the file was cut. */
function readTailLines(file, tail = TAIL_BYTES) {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - tail);
    const buffer = Buffer.alloc(size - start);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, start + offset);
      if (count <= 0) break;
      offset += count;
    }
    const lines = buffer.subarray(0, offset).toString('utf8').split(/\r?\n/);
    return start > 0 ? lines.slice(1) : lines;
  } finally {
    closeSync(fd);
  }
}

function isToolResultOnly(content) {
  return Array.isArray(content) && content.length > 0 && content.every((block) => block && typeof block === 'object' && block.type === 'tool_result');
}
function hasText(content) {
  if (typeof content === 'string') return content.trim() !== '';
  return Array.isArray(content) && content.some((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '');
}

/**
 * True when no assistant text follows the last user entry that is not only tool results.
 * With no such user entry in the tail, the answer is false (allow).
 */
export function lacksLineSinceLastPrompt(entries) {
  let prompt = -1;
  entries.forEach((entry, index) => {
    if (entry?.type === 'user' && !isToolResultOnly(entry.message?.content)) prompt = index;
  });
  if (prompt < 0) return false;
  return !entries.slice(prompt + 1).some((entry) => entry?.type === 'assistant' && hasText(entry.message?.content));
}

/** Rule: the main agent writes one short line to the person before its first tool call of a turn. */
function lineRule(hook, readLines, mode) {
  if (!(mode === 'line-direct' ? DIRECT_LINE_TOOLS : LINE_TOOLS).has(hook.tool_name)) return undefined;
  if (typeof hook.transcript_path !== 'string' || !hook.transcript_path) return undefined;
  const entries = [];
  for (const line of readLines(hook.transcript_path)) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line)); } catch { /* A cut or bad line is skipped. */ }
  }
  return lacksLineSinceLastPrompt(entries) ? LINE_REASON : undefined;
}

/** Rule A (direct chat): the main Agent does not call Bash, Glob or Grep. A subagent is not checked (decide returns before the rules). */
function agentRule(hook, _readLines, mode) {
  if (mode !== 'line-direct') return undefined;
  if (DIRECT_REFUSED_TOOLS.has(hook.tool_name)) return AGENT_REASON;
  if (hook.tool_name === 'Agent' && hook.tool_input?.run_in_background !== true) return BACKGROUND_REASON;
  return undefined;
}

/** The rules, in order. The first deny reason wins. */
const RULES = [agentRule, lineRule];

/** The deny reason, or undefined for an allow. `readLines` is for tests. */
export function decide(hook, mode, readLines = readTailLines) {
  try {
    if ((mode !== 'line' && mode !== 'line-direct') || !hook || typeof hook !== 'object') return undefined;
    if (typeof hook.agent_id === 'string' && hook.agent_id) return undefined;
    for (const rule of RULES) {
      const reason = rule(hook, readLines, mode);
      if (reason) return reason;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  try {
    const hook = JSON.parse(await readStdin());
    if (hook?.hook_event_name !== undefined && hook.hook_event_name !== 'PreToolUse') return;
    const reason = decide(hook, process.argv[2]);
    if (reason) process.stdout.write(denyOutput(reason));
  } catch { /* A bad hook input is an allow. */ }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
