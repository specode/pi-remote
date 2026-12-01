import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, mkdir, writeFile, rm, symlink, appendFile, utimes } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { once } from 'node:events';
import { Lines } from '../src/shared.ts';
import { EventBuffer } from '../src/buffer/index.ts';
import { Pool } from '../src/workers/index.ts';
import { Sessions } from '../src/sessions/index.ts';

// Each fake worker resolves this relative to its temporary cwd, never the user's agent directory.
process.env.PI_CODING_AGENT_DIR = './fake-agent';
export const fake = join(import.meta.dirname, 'fake-pi.mjs');
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-remote-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
function pool(t, opts = {}) {
  const p = new Pool({ executable: process.execPath, prefix: [fake], graceMs: 100, ...opts });
  t.after(() => p.close());
  return p;
}
async function until(f, ms = 2000) {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await sleep(10);
  assert.ok(f(), 'deadline expired');
}

test('LF framing: chunk boundaries, CRLF, U+2028/U+2029, split multi-byte UTF-8', () => {
  const lines = new Lines(),
    bytes = Buffer.from('{"text":"好\u2028\u2029了"}\r\n1\n2\n'),
    decoder = new TextDecoder();
  const result = [];
  for (const b of bytes) result.push(...lines.push(decoder.decode(Uint8Array.of(b), { stream: true })));
  assert.deepEqual(result, ['{"text":"好\u2028\u2029了"}', '1', '2']);
});

test('snapshot: completed vs partial content, authoritative ends, retries, UI set/clear/expiry', () => {
  const b = new EventBuffer();
  const snap = () => b.snapshot('id', '/a');
  const update = (type, contentIndex, extra = {}) =>
    b.accept({
      type: 'message_update',
      usage: { input: 1 },
      assistantMessageEvent: { type, contentIndex, ...extra },
    });
  b.accept({ type: 'agent_start' });
  b.accept({ type: 'message_start', message: { role: 'assistant', content: [] } });
  update('thinking_start', 0);
  update('thinking_delta', 0, { delta: 'why' });
  update('thinking_end', 0, { content: 'because' });
  update('text_delta', 1, { delta: 'hel' });
  update('text_delta', 1, { delta: 'lo' });
  assert.equal(snap().streamingMessage.content[1].text, 'hello');
  update('text_end', 1, { content: 'Hello!' });
  update('toolcall_start', 2, { id: 'call', toolName: 'read' });
  update('toolcall_delta', 2, { delta: '{"x"' });
  assert.equal(snap().streamingMessage.content[2].partialArgs, '{"x"');
  const toolCall = { type: 'toolCall', id: 'call', name: 'read', arguments: { x: 1 } };
  update('toolcall_end', 2, { toolCall });
  assert.deepEqual(snap().streamingMessage.content, [
    { type: 'thinking', thinking: 'because' },
    { type: 'text', text: 'Hello!' },
    toolCall,
  ]);
  assert.deepEqual(snap().messages, []);
  const final = { role: 'assistant', content: [toolCall], stopReason: 'toolUse' };
  b.accept({ type: 'message_end', message: final });
  b.accept({ type: 'agent_end' });
  assert.equal(snap().streamingMessage, null);
  assert.deepEqual(snap().messages, [final]);
  assert.equal(snap().isRunning, true);
  b.accept({ type: 'agent_settled' });
  assert.equal(snap().isRunning, false);
  const ui = (method, extra) => b.accept({ type: 'extension_ui_request', method, id: method, ...extra });
  ui('notify', {});
  ui('setStatus', { statusKey: '__proto__', statusText: 'here' });
  ui('setWidget', { widgetKey: 'w', widgetLines: ['w'] });
  ui('confirm', {});
  ui('input', { timeout: 0 });
  assert.equal(snap().statuses.__proto__, 'here');
  assert.equal(snap().widgets.w.method, 'setWidget');
  assert.deepEqual(
    snap().pendingDialogs.map((x) => x.id),
    ['confirm'],
  );
  ui('setStatus', { statusKey: '__proto__' });
  ui('setWidget', { widgetKey: 'w' });
  assert.deepEqual(snap().statuses, {});
  assert.deepEqual(snap().widgets, {});
});

test('dialog deadlines use receipt time, survive reconnect, and exclude untimed or expired dialogs', (t) => {
  const b = new EventBuffer(), snapshot = () => b.snapshot('w', '/');
  let now = Date.parse('2030-01-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  b.accept({ type: 'extension_ui_request', id: 'timed', method: 'input', timeout: 5000 });
  b.accept({ type: 'extension_ui_request', id: 'untimed', method: 'confirm' });
  b.accept({ type: 'extension_ui_request', id: 'notice', method: 'notify', timeout: 10000 });
  const expected = { timed: '2030-01-01T00:00:05.000Z' };
  assert.deepEqual(snapshot().dialogDeadlines, expected);
  now += 4999;
  assert.deepEqual(snapshot().dialogDeadlines, expected);
  now++;
  assert.deepEqual(snapshot().dialogDeadlines, {});
  assert.deepEqual(snapshot().pendingDialogs.map(d => d.id), ['untimed']);
});

test('running tools are keyed independently; keep only the latest update and never revive ended calls', () => {
  const b = new EventBuffer(), tools = () => b.snapshot('w', '/').runningTools;
  const start = id => b.accept({ type: 'tool_execution_start', toolCallId: id, toolName: 'read', args: { path: id } });
  const update = (id, n) => b.accept({ type: 'tool_execution_update', toolCallId: id, partialResult: { n } });
  update('never-started', 1);
  assert.deepEqual(tools(), {});
  start('a'); start('b'); update('a', 1); update('a', 2);
  assert.deepEqual(tools(), {
    a: { toolName: 'read', args: { path: 'a' }, partialResult: { n: 2 } },
    b: { toolName: 'read', args: { path: 'b' }, partialResult: null },
  });
  b.accept({ type: 'tool_execution_end', toolCallId: 'a' });
  update('a', 3);
  assert.deepEqual(Object.keys(tools()), ['b']);
  b.accept({ type: 'agent_settled' });
  assert.deepEqual(tools(), {});
});

test('read-only index: sort/group by header cwd; mtime invalidation; skip malformed files and symlinks', async (t) => {
  const d = await temp(t),
    storage = join(d, 'sessions'),
    root = join(d, 'root'),
    bucket = join(storage, 'not-encoded');
  await Promise.all([mkdir(bucket, { recursive: true }), mkdir(root)]);
  const file = join(bucket, 'a.jsonl'),
    gone = join(d, 'gone');
  const header = (cwd, id) => JSON.stringify({ type: 'session', cwd, id }) + '\n';
  await writeFile(
    file,
    header(root, 'a') +
      JSON.stringify({
        type: 'message',
        message: { role: 'user', content: [{ type: 'text', text: 'hi\u2028you' }] },
      }) +
      '\n',
  );
  await writeFile(join(bucket, 'b.jsonl'), header(gone, 'b'));
  await utimes(join(bucket, 'b.jsonl'), 1, 1);
  await writeFile(join(bucket, 'corrupt.jsonl'), '{broken\n');
  await symlink(file, join(bucket, 'escape.jsonl'));
  const s = new Sessions(storage, root);
  const dirs = await s.dirs();
  assert.deepEqual(
    dirs.map((x) => [x.cwd, x.sessionCount, x.exists]),
    [
      [root, 1, true],
      [gone, 1, false],
    ],
  );
  assert.equal((await s.list(root))[0].firstMessage, 'hi\u2028you');
  await appendFile(file, '{"type":"session_info","name":"new"}\n');
  assert.equal((await s.list(root))[0].name, 'new');
  await assert.rejects(s.sessionFile(join(bucket, 'escape.jsonl')), { status: 403 });
  await assert.rejects(s.sessionFile(join(d, 'out.jsonl')), { status: 403 });
});

test('pool: one file one worker, out-of-order RPC, inherited control environment removed, crash tail/reopen', async (t) => {
  const d = await temp(t),
    p = pool(t),
    file = join(d, 's.jsonl');
  await writeFile(file, '');
  const prev = process.env.PI_SUBAGENT_TEST_MARKER;
  process.env.PI_SUBAGENT_TEST_MARKER = 'do-not-inherit';
  t.after(() => {
    if (prev === undefined) delete process.env.PI_SUBAGENT_TEST_MARKER;
    else process.env.PI_SUBAGENT_TEST_MARKER = prev;
  });
  const [a, b] = await Promise.all([p.open(d, file), p.open(d, file)]);
  assert.equal(a, b);
  const results = await Promise.all(['get_commands', 'get_session_stats'].map((type) => a.command({ type })));
  assert.deepEqual(
    results.map((r) => r.data),
    [{ commands: ['slow'] }, { marker: 'fast' }],
  );
  assert.notEqual(results[0].id, results[1].id);
  assert.throws(() => a.command({ type: 'bash' }), { status: 403 });
  assert.throws(() => a.command({ type: 'get_state', id: 'x' }), { status: 400 });
  await assert.rejects(a.command({ type: 'prompt', message: 'crash' }), /simulated crash/);
  await a.closed;
  assert.equal(a.buf.exited.code, 7);
  assert.match(a.buf.exited.stderrTail, /simulated crash/);
  assert.notEqual((await p.open(d, file)).id, a.id);
  await assert.rejects(p.open(join(d, 'missing'), null), /ENOENT/);
});

test('idle eviction: never while running or attached; stdin EOF then kill deadline', async (t) => {
  const d = await temp(t),
    p = pool(t, { idleMs: 100, pollMs: 10, graceMs: 50, prefix: [fake, '--ignore-eof'] });
  const w = await p.open(d, null);
  await w.command({ type: 'prompt', message: 'run' });
  await sleep(220);
  assert.equal(w.closing, false);
  w.clients++;
  await w.command({ type: 'abort' });
  await sleep(220);
  assert.equal(w.closing, false);
  w.clients--;
  w.idleSince = Date.now();
  await until(() => w.buf.exited !== null);
  assert.equal(w.buf.exited.signal, 'SIGKILL');
  await until(() => !p.workers.has(w.id));
});

test('external idle append warns once, blocks writes and reloads; own writes do not warn', async (t) => {
  const d = await temp(t),
    p = pool(t, { pollMs: 20 }),
    file = join(d, 's.jsonl');
  await writeFile(file, '');
  const w = await p.open(d, file);
  await w.command({ type: 'set_session_name', name: 'own' });
  w.inspectFile();
  assert.equal(w.buf.externallyModified, false);
  const event = once(w, 'wire', { signal: AbortSignal.timeout(1000) });
  await appendFile(file, 'external\n');
  await event;
  await until(() => w.buf.externallyModified);
  assert.throws(() => w.command({ type: 'set_session_name', name: 'no' }), { status: 409 });
  const fresh = await p.open(d, file);
  assert.notEqual(fresh.id, w.id);
  assert.equal(w.buf.exited.code, 0);
});
