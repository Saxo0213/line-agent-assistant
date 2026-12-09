// Lint rule: `new Error(...)` in production source must carry a `code`.
//
// The repository has no ESLint. This script uses the TypeScript parser that the repository already installs.
// A codeless error shows only as `name:Error` in a diagnostic, so a new one is an error.
//
// Allowed forms:
//   Object.assign(new Error('x'), { code: 'X' })   an object literal with a `code` property
//   a line that holds the marker `codeless-error-ok` (use it only with a reason in the same comment)
//
// Baseline: `scripts/error-code-baseline.json` holds the count of existing violations per file.
// A file fails when its count is higher than its baseline. A file that is not in the baseline has the baseline 0.
// A fix lowers a count. Ratchet: a file whose count is lower than its baseline also fails. Lower the baseline number in the same change.
// Reason for a count baseline and not a line baseline: line numbers move on every edit, counts do not.
//
// Usage: node scripts/check-error-codes.mjs           check (exit 1 on a new violation)
//        node scripts/check-error-codes.mjs --print   print the current counts as baseline JSON

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// In scope: the four main-side trees, plus packages/line-chrome/src (8 violations) and packages/contracts/src (0 violations).
// Out of scope: apps/desktop/src/renderer, apps/desktop/src/preload and apps/desktop/src/mcp-stdio-bridge. They run outside the
// main process, and their errors do not reach the audit through diagnosticFailure.
export const SOURCE_TREES = ['apps/desktop/src/main', 'packages/database/src', 'packages/line-worker/src', 'packages/agent-bridge/src',
  'packages/line-chrome/src', 'packages/contracts/src'];
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'fixtures', 'test', 'tests', '__tests__']);
const EXEMPT_MARKER = 'codeless-error-ok';

function hasCodeProperty(node) {
  return ts.isObjectLiteralExpression(node) && node.properties.some((property) =>
    (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) && property.name.getText() === 'code');
}

function isObjectAssignWithCode(call, target) {
  return ts.isCallExpression(call) && call.arguments[0] === target && call.expression.getText() === 'Object.assign'
    && call.arguments.slice(1).some(hasCodeProperty);
}

/** The 1-based lines of every `new Error(...)` in a source text that has no `code`. */
export function findCodelessErrors(sourceText, fileName = 'file.ts') {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const lines = sourceText.split('\n');
  const found = [];
  const visit = (node) => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Error') {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
      const exempt = lines[line]?.includes(EXEMPT_MARKER) || lines[line - 1]?.includes(EXEMPT_MARKER);
      if (!exempt && !isObjectAssignWithCode(node.parent, node)) found.push(line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

async function* sourceFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) { if (!SKIPPED_DIRECTORIES.has(entry.name)) yield* sourceFiles(full); }
    else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec|testkit)\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) yield full;
  }
}

export async function countViolations() {
  const counts = {};
  for (const tree of SOURCE_TREES) {
    for await (const file of sourceFiles(path.join(root, tree))) {
      const lines = findCodelessErrors(await readFile(file, 'utf8'), file);
      if (lines.length > 0) counts[path.relative(root, file).split(path.sep).join('/')] = lines;
    }
  }
  return counts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const counts = await countViolations();
  if (process.argv.includes('--print')) {
    const sorted = Object.fromEntries(Object.keys(counts).sort().map((file) => [file, counts[file].length]));
    process.stdout.write(`${JSON.stringify(sorted, null, 1)}\n`);
  } else {
    const baseline = JSON.parse(await readFile(path.join(root, 'scripts/error-code-baseline.json'), 'utf8'));
    let failed = false;
    for (const [file, allowed] of Object.entries(baseline)) {
      const count = counts[file]?.length ?? 0;
      if (count < allowed) {
        failed = true;
        console.error(`${file}: ${count} codeless new Error, baseline ${allowed}. Lower the baseline to ${count} in scripts/error-code-baseline.json${count === 0 ? ' (remove the entry)' : ''}.`);
      }
    }
    for (const [file, lines] of Object.entries(counts)) {
      const allowed = baseline[file] ?? 0;
      if (lines.length > allowed) {
        failed = true;
        console.error(`${file}: ${lines.length} codeless new Error (baseline ${allowed}). Lines: ${lines.join(', ')}. Add a code: Object.assign(new Error(message), { code: 'CODE' }).`);
      }
    }
    if (failed) process.exit(1);
    const total = Object.values(counts).reduce((sum, lines) => sum + lines.length, 0);
    console.log(`check-error-codes: no new codeless Error (${total} baseline violations remain).`);
  }
}
