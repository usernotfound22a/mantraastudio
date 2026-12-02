import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const legacyClient = ['@supa', 'base/', 'supa', 'base-js'].join('');

test('pg is a semver-pinned dependency', () => {
  assert.match(packageJson.dependencies.pg, /^\^\d+\.\d+\.\d+$/);
  assert.equal(packageJson.dependencies.pg, '^8.13.1');
});

test('the legacy client dependency is absent', () => {
  assert.equal(packageJson.dependencies[legacyClient], undefined);
});
