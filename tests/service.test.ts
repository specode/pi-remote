import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { listenAll } from '../src/listen.ts';
import { LABEL, plist, service } from '../src/service/index.ts';

test('listenAll 在 tailnet 地址晚到时补上监听和 Host', async (t) => {
  const server = createServer((_, res) => res.end('ok'));
  const c = { port: 0, listen: 'tailscale', hostname: '', directHosts: undefined as string[] | undefined };
  let tailnet: string[] = [],
    asked = 0;
  const l = listenAll(server, c, () => assert.fail('不应致命'), {
    // 测试里无法绑定真实的 100.64/10 地址，用另一个回环名代替；端口 0 互不冲突。
    addresses: () => ({ v4: tailnet, tailnet }),
    askName: () => (asked++, tailnet.length ? 'mac.tail1234.ts.net' : ''),
    pollMs: 20,
  });
  t.after(() => l.close());
  await sleep(60);
  assert.equal(l.servers().length, 1);
  assert.equal(asked, 1, '没有 tailnet 地址时不反复调用 tailscale CLI');
  assert.ok(!c.directHosts!.includes('mac'));

  tailnet = ['localhost'];
  await sleep(120);
  const [first, late] = l.servers();
  assert.equal(l.servers().length, 2);
  assert.ok(late.listening && first.listening);
  assert.equal(c.hostname, 'mac.tail1234.ts.net');
  assert.ok(c.directHosts!.includes('mac') && c.directHosts!.includes('mac.tail1234.ts.net'));
  const at = late.address() as { address: string; family: string; port: number };
  const res = await fetch(`http://${at.family === 'IPv6' ? `[${at.address}]` : at.address}:${at.port}/`);
  assert.equal(await res.text(), 'ok');

  const before = asked;
  await sleep(80);
  assert.equal(asked, before, '就绪后停止轮询');
});

test('extraListen 只在本机持有该地址时绑定，并放行对应 Host', async (t) => {
  t.mock.method(console, 'log', () => {});
  const c = {
    port: 0,
    listen: 'loopback',
    hostname: 'h.x.ts.net',
    extraListen: ['localhost'],
    directHosts: undefined as string[] | undefined,
  };
  let v4: string[] = [];
  const l = listenAll(createServer(), c, () => assert.fail('不应致命'), {
    addresses: () => ({ v4, tailnet: [] }),
    pollMs: 20,
  });
  t.after(() => l.close());
  await sleep(60);
  assert.equal(l.servers().length, 1);
  assert.ok(c.directHosts!.includes('localhost'));
  v4 = ['localhost'];
  await sleep(100);
  assert.equal(l.servers().length, 2);
  assert.ok(l.servers()[1].listening);
});

test('listenAll 启动时的监听失败是致命的', async (t) => {
  const busy = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => busy.once('listening', r));
  t.after(() => busy.close());
  const c = { port: (busy.address() as { port: number }).port, listen: 'loopback', hostname: 'h.x.ts.net' };
  const error = t.mock.method(console, 'error', () => {});
  const fatal = await new Promise<boolean>((done) => {
    const l = listenAll(createServer(), c, () => (l.close(), done(true)), {
      addresses: () => ({ v4: [], tailnet: [] }),
    });
  });
  assert.ok(fatal);
  assert.match(error.mock.calls[0].arguments[0], /EADDRINUSE/);
});

test('plist 经登录 shell 启动并转义路径', () => {
  const xml = plist({
    shell: '/bin/zsh',
    entry: '/Users/a&b/pi-remote/src/server.ts',
    log: '/Users/a&b/Library/Logs/pi-remote.log',
    home: '/Users/a&b',
    config: '/tmp/<c>.json',
  });
  assert.ok(xml.includes(`<string>${LABEL}</string>`));
  assert.ok(
    xml.includes(
      '<string>/bin/zsh</string>\n    <string>-lic</string>\n    <string>exec node "$0"</string>\n' +
        '    <string>/Users/a&amp;b/pi-remote/src/server.ts</string>',
    ),
  );
  assert.ok(xml.includes('<key>PI_REMOTE_CONFIG</key>\n    <string>/tmp/&lt;c&gt;.json</string>'));
  assert.ok(!xml.includes('a&b'));
  assert.ok(!plist({ shell: '/bin/zsh', entry: '/e', log: '/l', home: '/h' }).includes('EnvironmentVariables'));
});

test('service 拒绝未知子命令', async () => {
  await assert.rejects(service([]), /用法/);
  await assert.rejects(service(['start']), /用法/);
  await assert.rejects(service(['status', 'x']), /用法/);
});
