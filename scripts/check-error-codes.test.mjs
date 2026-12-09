import assert from 'node:assert/strict';
import test from 'node:test';
import { findCodelessErrors } from './check-error-codes.mjs';

test('reports a new Error without a code and accepts the allowed forms', () => {
  const text = [
    "throw new Error('bad');",
    "throw Object.assign(new Error('ok'), { code: 'OK_CODE' });",
    "throw Object.assign(new Error('no code'), { name: 'TimeoutError' });",
    "throw new Error('exempt'); // codeless-error-ok: test double",
    "class Coded extends Error {}",
    "throw new Coded('x');",
  ].join('\n');
  assert.deepEqual(findCodelessErrors(text), [1, 3]);
});
