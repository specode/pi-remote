import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readModelSettings } from '../src/workers/model-settings.ts';
import { resolveScope } from '../src/workers/model-scope.ts';
import { visibleModels } from '../web/app/chat/model-list.js';

const models = [
  { provider: 'a', id: 'sol-2', name: 'Sun' },
  { provider: 'b', id: 'sol-2', name: 'Sun' },
  { provider: 'a', id: 'sol-2-20250101' },
  { provider: 'a', id: 'sol-1' },
  { provider: 'b', id: 'a/sol-1' },
  { provider: 'b', id: 'box[1m]' },
  { provider: 'a/b', id: 'box1' },
  { provider: 'a/b', id: 'box1:low' },
];
const scope = (...patterns: string[]) => resolveScope(patterns, models).map(m => models.indexOf(m));

test('scope: exact provider (including slash), ambiguous bare ids, literal colons/brackets before patterns', () => {
  assert.deepEqual(scope(' a/Sol-1 '), [3]);
  assert.deepEqual(scope('SOL-2:high'), [0, 1]);
  assert.deepEqual(scope('A/B/box1:low'), [7]);
  assert.deepEqual(scope('box[1m]:max'), [5]);
});
test('scope: fuzzy id/name prefers an alias, provider constraint, lenient non-glob suffix', () => {
  assert.deepEqual(scope('Sun'), [0, 1]);
  assert.deepEqual(scope('a/sol'), [0]);
  assert.deepEqual(scope('a/sol-1:oops'), [3]);
  assert.deepEqual(scope('a/*:oops', 'unavailable'), []);
});
test('scope: case-insensitive slash-aware globs, pattern order, catalog order and first occurrence', () => {
  assert.deepEqual(scope('B/SOL-?', 'SOL-[12]:off', 'a/**/box?', 'SOL-2:high'), [1, 0, 3, 6]);
  assert.deepEqual(scope('b/*'), [1, 5]);
  assert.deepEqual(scope('b/**'), [1, 4, 5]);
  assert.deepEqual(scope(String.raw`box\[1m\]*`), [5]);
  assert.deepEqual(scope(), []);
});

test('settings: only trusted cwd overrides, arrays replace, empty list clears, missing key inherits', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'picker-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'group', 'project'), agent = join(dir, 'agent');
  await Promise.all([mkdir(join(cwd, '.pi'), { recursive: true }), mkdir(agent)]);
  const global = join(agent, 'settings.json'), project = join(cwd, '.pi/settings.json'), trust = join(agent, 'trust.json');
  const read = () => readModelSettings(cwd, agent);
  const write = (path, data) => writeFile(path, JSON.stringify(data));
  const base = { enabledModels: ['a/*'], defaultProvider: 'a', defaultModel: 'one' };
  await write(global, base);
  await write(project, { enabledModels: ['b/*'], defaultModel: 'two' });
  assert.deepEqual(await read(), { patterns: ['a/*'], defaultModel: { provider: 'a', id: 'one' } });
  await write(trust, { [dir]: true });
  assert.deepEqual(await read(), { patterns: ['b/*'], defaultModel: { provider: 'a', id: 'two' } });
  await write(trust, { [dir]: true, [cwd]: false });
  await write(global, { ...base, defaultProjectTrust: 'always' });
  assert.deepEqual((await read()).patterns, ['a/*']);
  await rm(trust);
  await write(project, { enabledModels: [] });
  assert.deepEqual((await read()).patterns, []);
  await write(project, { defaultProvider: 'c' });
  assert.deepEqual((await read()).patterns, ['a/*']);
  await writeFile(project, '{');
  assert.deepEqual((await read()).patterns, ['a/*']);
  await rm(project);
  await write(join(dir, 'not-settings'), { enabledModels: ['never-read'] });
  await symlink(join(dir, 'not-settings'), project);
  assert.deepEqual((await read()).patterns, ['a/*']);
});

test('picker views: scoped order vs current/default/provider; stable provider order; search and no results', () => {
  const list = models.map((m, i) => ({ ...m, scopeIndex: [1, 2, null, 0][i] ?? null, isDefault: i === 4 }));
  const ids = (scoped, query = '') => visibleModels(list, scoped, query, list[1]).map(m => list.indexOf(m));
  assert.deepEqual(ids(true), [3, 0, 1]);
  assert.deepEqual(ids(false), [1, 4, 0, 2, 3, 6, 7, 5]);
  assert.deepEqual(ids(false, 'SUN  b/'), [1]);
  assert.deepEqual(ids(true, 'nope'), []);
  assert.deepEqual(ids(false, '默认'), [4]);
});
