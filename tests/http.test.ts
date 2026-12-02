import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { Sessions } from '../src/sessions/index.ts';
import { Pool } from '../src/workers/index.ts';
import { httpService } from '../src/http/index.ts';

process.env.PI_CODING_AGENT_DIR = './fake-agent';
async function app(t, requireIdentity = true) {
  const d = await realpath(await mkdtemp(join(tmpdir(), 'pi-remote-http-'))),
    storage = join(d, 'sessions'),
    root = join(d, 'root'),
    web = join(d, 'static'),
    file = join(storage, 'bucket', 'demo.jsonl');
  await Promise.all([
    mkdir(join(storage, 'bucket'), { recursive: true }),
    mkdir(join(root, 'child'), { recursive: true }),
    mkdir(web),
  ]);
  await writeFile(file, JSON.stringify({ type: 'session', cwd: root, id: 's' }) + '\n');
  await writeFile(join(web, 'index.html'), 'page');
  await writeFile(join(web, 'app.js'), 'export {};');
  await symlink(file, join(web, 'leak'));
  await symlink(d, join(root, 'escape'));
  const pool = new Pool({
    executable: process.execPath,
    prefix: [join(import.meta.dirname, 'fake-pi.mjs')],
    pollMs: 100,
    graceMs: 250,
  });
  const server = httpService(new Sessions(storage, root), pool, web, {
    hostname: 'host.test.ts.net',
    login: 'me@example.org',
    requireIdentity,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await pool.close();
    await rm(d, { recursive: true, force: true });
  });
  const call = async (
    path: string,
    { body = undefined, headers = {}, method = body ? 'POST' : 'GET' }: any = {},
  ) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    });
    const result = once(req, 'response');
    req.end(body ? JSON.stringify(body) : undefined);
    const [res] = await result;
    let raw = '';
    for await (const chunk of res) raw += chunk;
    return {
      status: res.statusCode,
      headers: res.headers,
      data: res.headers['content-type']?.includes('application/json') ? JSON.parse(raw) : raw,
    };
  };
  return { d, file, root, web, pool, call, port };
}

test('Host, Origin, proxy identity checked on API and static; disabling login never disables Host/Origin', async (t) => {
  const { call, port } = await app(t),
    host = 'host.test.ts.net',
    tail = { Host: host, 'Tailscale-User-Login': 'me@example.org', Origin: 'https://' + host };
  for (const headers of [
    { Host: 'evil.test' },
    { Origin: 'null' },
    { Origin: 'http://localhost:1234' },
    { 'Sec-Fetch-Site': 'cross-site' },
    { Host: host },
    { Host: host, 'Tailscale-User-Login': 'somebody' },
    { 'X-Forwarded-Host': host },
    { ...tail, Origin: 'http://' + host },
  ]) {
    const r = await call('/api/dirs', { headers });
    assert.deepEqual([r.status, typeof r.data.error], [403, 'string']);
  }
  const navigation = {
    'Sec-Fetch-Site': 'cross-site',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Dest': 'document',
  };
  assert.equal((await call('/', { headers: navigation })).status, 200);
  assert.equal((await call('/api/dirs', { headers: navigation })).status, 403);
  assert.equal((await call('/api/dirs', { headers: tail })).status, 200);
  assert.equal((await call('/', { headers: { Host: host } })).status, 403);
  assert.equal(
    (await call('/api/dirs', { headers: { Host: `localhost:${port}`, Origin: `http://localhost:${port}` } }))
      .status,
    200,
  );
  const off = await app(t, false);
  assert.equal((await off.call('/', { headers: { Host: host } })).status, 200);
  assert.equal((await off.call('/', { headers: { Host: 'evil' } })).status, 403);
});

test('static MIME and traversal; browse only children, realpath boundary; open rejects arbitrary files/cwd', async (t) => {
  const { call, root, d, file } = await app(t);
  assert.equal((await call('/')).data, 'page');
  assert.match((await call('/app.js')).headers['content-type'], /javascript/);
  for (const path of ['/%2e%2e/DESIGN.md', '/leak', '//evil']) assert.equal((await call(path)).status, 403);
  const listing = await call('/api/browse');
  assert.deepEqual(listing.data, {
    path: root,
    root,
    parent: null,
    entries: [{ name: 'child', path: join(root, 'child') }],
  });
  assert.equal((await call('/api/browse?path=' + encodeURIComponent(join(root, 'child')))).data.parent, root);
  for (const path of [d, join(root, 'escape'), join(d, 'root-other')])
    assert.equal((await call('/api/browse?path=' + encodeURIComponent(path))).status, 403);
  for (const body of [{ path: join(d, 'a.jsonl') }, { cwd: d }, { cwd: join(root, 'escape') }])
    assert.equal((await call('/api/sessions/open', { body })).status, 403);
  assert.equal((await call('/api/sessions/open', { body: { path: file, cwd: root } })).status, 400);
  assert.equal(
    (await call('/api/sessions/open', { body: { cwd: root }, headers: { 'Content-Type': 'text/plain' } }))
      .status,
    415,
  );
  const newDir = join(root, 'child'),
    w = (await call('/api/sessions/open', { body: { cwd: newDir } })).data;
  const pending = (await call('/api/sessions?cwd=' + encodeURIComponent(newDir))).data.sessions[0];
  assert.equal(pending.workerId, w.workerId);
  assert.deepEqual((await call('/api/sessions/open', { body: { path: pending.path } })).data, w);
  assert.equal((await call('/api/dirs')).data.dirs.find((d) => d.cwd === newDir).sessionCount, 1);
});

test('CSP permits the checked-in import map syntax, not arbitrary inline JavaScript', async (t) => {
  const { web, call } = await app(t);
  const map = '\n{"imports":{}}\n',
    digest = createHash('sha256').update(map).digest('base64');
  await writeFile(
    join(web, 'index.html'),
    '<script type="importmap">' + map + '</script><script>inline()</script>',
  );
  const response = await call('/');
  assert.ok(
    response.headers['content-security-policy'].includes("script-src 'self' 'sha256-" + digest + "';"),
  );
});

test('worker model picker combines only RPC models with startup settings and projects safe fields', async t => {
  const { root, call } = await app(t);
  const agent = join(root, 'fake-agent');
  await mkdir(agent);
  const settings = join(agent, 'settings.json');
  await writeFile(settings, JSON.stringify({ enabledModels: ['b/*:high', 'missing'], defaultProvider: 'a', defaultModel: 'one' }));
  const open = async () => '/api/workers/' + (await call('/api/sessions/open', { body: { cwd: root } })).data.workerId + '/models';
  const url = await open();
  const expected = [
    { provider: 'a', id: 'one', name: 'First', scopeIndex: null, isDefault: true },
    { provider: 'b', id: 'two', name: 'Second', reasoning: true, scopeIndex: 0, isDefault: false },
  ];
  assert.deepEqual((await call(url)).data.models, expected);
  await writeFile(settings, '{}');
  assert.deepEqual((await call(url)).data.models, expected);
  assert.ok((await call(await open())).data.models.every(m => m.scopeIndex === null && !m.isDefault));
  assert.equal((await call(url, { body: { cwd: '/' } })).status, 404);
});

async function connect(port: number, path: string) {
  const abort = new AbortController(),
    res = await fetch(`http://127.0.0.1:${port}${path}`, { signal: abort.signal });
  assert.match(res.headers.get('content-type'), /^text\/event-stream/);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  return {
    close: () => abort.abort(),
    async next() {
      while (!buf.includes('\n\n')) {
        const r = await reader.read();
        if (r.done) throw Error('premature EOF');
        buf += r.value;
      }
      const n = buf.indexOf('\n\n'),
        frame = buf.slice(0, n);
      buf = buf.slice(n + 2);
      const [event, data] = frame.split('\n');
      return { event: event.slice(7), data: JSON.parse(data.slice(6)) };
    },
  };
}

test('SSE sends a named ping with empty JSON every 15 seconds after snapshot', { timeout: 5000 }, async t => {
  const { root, pool, port } = await app(t);
  const w = await pool.open(root, null);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const s = await connect(port, '/api/workers/' + w.id + '/events');
  try {
    assert.equal((await s.next()).event, 'snapshot');
    for (let i = 0; i < 2; i++) {
      t.mock.timers.tick(14999);
      // A marker flushes the stream and makes any premature heartbeat observable.
      w.emit('wire', 'rpc', { type: 'marker' });
      assert.deepEqual(await s.next(), { event: 'rpc', data: { type: 'marker' } });
      t.mock.timers.tick(1);
      assert.deepEqual(await s.next(), { event: 'ping', data: {} });
    }
  } finally { s.close(); }
});

test(
  'HTTP + real pipes: shared open, snapshot first, live RPC, resume in-flight dialog, answer, crash and reconnect',
  { timeout: 10000 },
  async (t) => {
    const { call, root, file, port } = await app(t);
    assert.equal((await call('/api/dirs')).data.dirs[0].cwd, root);
    const open = () => call('/api/sessions/open', { body: { path: file } }),
      a = await open(),
      id = a.data.workerId;
    assert.ok(id);
    assert.deepEqual((await open()).data, a.data);
    const url = '/api/workers/' + id,
      cmd = (body) => call(url + '/command', { body });
    assert.equal((await cmd({ type: 'export_html' })).status, 403);
    const s = await connect(port, url + '/events');
    let first = await s.next();
    assert.equal(first.event, 'snapshot');
    assert.equal(first.data.statuses.fake, 'ready');
    assert.deepEqual(first.data.messages, []);
    const ack = await cmd({ type: 'prompt', message: 'dialog' });
    assert.equal(ack.data.data.disposition, 'started');
    assert.equal((await s.next()).data.type, 'agent_start');
    s.close();
    const list = await call('/api/sessions?cwd=' + encodeURIComponent(root));
    assert.equal(list.data.sessions[0].workerId, id);
    assert.equal(list.data.sessions[0].running, true);
    const s2 = await connect(port, url + '/events');
    first = await s2.next();
    assert.equal(first.event, 'snapshot');
    assert.equal(first.data.streamingMessage.content[0].text, '好\u2028');
    assert.equal(first.data.messages.length, 1);
    assert.equal(first.data.pendingDialogs[0].id, 'confirm-id');
    assert.ok(Date.parse(first.data.dialogDeadlines['confirm-id']) > Date.now());
    assert.deepEqual(first.data.runningTools, {});
    const answer = (body) => call(url + '/ui-response', { body });
    assert.equal((await answer({ id: 'confirm-id', value: 'wrong' })).status, 400);
    assert.deepEqual((await answer({ id: 'confirm-id', confirmed: true })).data, { ok: true });
    assert.equal((await answer({ id: 'confirm-id', confirmed: false })).status, 409);
    let resolved = false,
      settled = false;
    while (!resolved || !settled) {
      const e = await s2.next();
      if (e.data.type === 'agent_settled') settled = true;
      if (e.event === 'worker' && e.data.type === 'dialog_resolved' && e.data.id === 'confirm-id')
        resolved = true;
    }
    s2.close();
    const s3 = await connect(port, url + '/events');
    first = await s3.next();
    assert.equal(first.data.isRunning, false);
    assert.equal(first.data.streamingMessage, null);
    assert.equal(first.data.messages.length, 2);
    assert.deepEqual(first.data.pendingDialogs, []);
    assert.deepEqual(first.data.dialogDeadlines, {});
    assert.equal(first.data.statuses.confirmed, 'true');
    assert.equal((await cmd({ type: 'prompt', message: 'crash' })).status, 502);
    const exit = await s3.next();
    assert.equal(exit.event, 'worker');
    assert.equal(exit.data.code, 7);
    s3.close();
    const s4 = await connect(port, url + '/events');
    assert.equal((await s4.next()).data.exited.code, 7);
    s4.close();
  },
);

test('reload 与 ask 接口：后台进程重新加载前通知页面；问卷回答只对终端宿主开放', async (t) => {
  const { file, port, call } = await app(t, false);
  const id = (await call('/api/sessions/open', { body: { path: file } })).data.workerId;
  const sse = await connect(port, `/api/workers/${id}/events`);
  t.after(() => sse.close());
  const snap = await sse.next();
  assert.deepEqual(snap.data.host, { kind: 'worker' });
  assert.deepEqual(snap.data.asks, []);
  const ask = await call(`/api/workers/${id}/ask`, { body: { toolCallId: 'x', answers: [] } });
  assert.equal(ask.status, 409);
  assert.equal((await call(`/api/workers/${id}/command`, { body: { type: 'get_last_assistant_text' } })).status, 200);
  assert.equal((await call(`/api/workers/${id}/command`, { body: { type: 'reload' } })).status, 403, 'reload 只走专用接口');
  assert.deepEqual((await call(`/api/workers/${id}/reload`, { body: {} })).data, { ok: true });
  let e;
  do e = await sse.next();
  while (e.event !== 'worker');
  assert.deepEqual(e.data, { type: 'detached', reason: 'reload' });
  const again = (await call('/api/sessions/open', { body: { path: file } })).data.workerId;
  assert.notEqual(again, id);
});
