import { homedir, hostname as osHostname, networkInterfaces } from 'node:os';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { join, isAbsolute } from 'node:path';
import { readFile } from 'node:fs/promises';
import { Sessions } from './sessions/index.ts';
import { Pool } from './workers/index.ts';
import { httpService } from './http/index.ts';

async function main() {
  const home = homedir(),
    path = process.env.PI_REMOTE_CONFIG ?? join(home, '.config/pi-remote/config.json');
  let overrides = {};
  try {
    overrides = JSON.parse(await readFile(path, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT' || process.env.PI_REMOTE_CONFIG) throw e;
  }
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides))
    throw Error('配置必须是 JSON 对象');
  const defaults = {
    port: 8787,
    listen: 'tailscale',
    hostname: '',
    login: '',
    requireIdentity: false,
    browseRoot: join(home, 'Code'),
    piExecutable: 'pi',
    idleMinutes: 15,
  };
  for (const key of Object.keys(overrides))
    if (!Object.hasOwn(defaults, key)) throw Error('未知配置项：' + key);
  const c = { ...defaults, ...overrides };
  if (
    !Number.isInteger(c.port) ||
    c.port < 1 ||
    c.port > 65535 ||
    !['loopback', 'tailscale', 'all'].includes(c.listen) ||
    typeof c.requireIdentity !== 'boolean' ||
    typeof c.hostname !== 'string' ||
    (c.hostname !== '' && !/^(?:[a-z0-9-]+\.)+ts\.net$/.test(c.hostname)) ||
    typeof c.login !== 'string' ||
    !Number.isFinite(c.idleMinutes) ||
    c.idleMinutes <= 0 ||
    typeof c.piExecutable !== 'string' ||
    !c.piExecutable ||
    typeof c.browseRoot !== 'string'
  )
    throw Error('配置值无效，见 README.zh-CN.md');
  if (c.browseRoot.startsWith('~/')) c.browseRoot = join(home, c.browseRoot.slice(2));
  if (!isAbsolute(c.browseRoot)) throw Error('browseRoot 必须是绝对路径或以 ~/ 开头');
  // Tailscale-User-Login 只有经 tailscale serve 转发才可信；直连监听时任何客户端都能伪造。
  if (c.requireIdentity && c.listen !== 'loopback')
    throw Error("requireIdentity 只能与 listen: 'loopback'（配合 tailscale serve）一起使用");
  const v4 = Object.values(networkInterfaces())
    .flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal)
    .map((a) => a.address);
  // Tailscale 使用 CGNAT 段 100.64.0.0/10。
  const tailnet = v4.filter((a) => {
    const [x, y] = a.split('.').map(Number);
    return x === 100 && y >= 64 && y <= 127;
  });
  const binds =
    c.listen === 'all' ? ['0.0.0.0'] : c.listen === 'tailscale' ? ['127.0.0.1', ...tailnet] : ['127.0.0.1'];
  // 未配置 hostname 时向 tailscale CLI 询问本机的 MagicDNS 名；失败则只用系统主机名。
  if (!c.hostname)
    try {
      const self = JSON.parse(
        execFileSync('tailscale', ['status', '--json'], { timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).toString(),
      ).Self;
      const name = String(self?.DNSName ?? '').replace(/\.$/, '').toLowerCase();
      if (/^(?:[a-z0-9-]+\.)+ts\.net$/.test(name)) c.hostname = name;
    } catch {}
  const short = (c.hostname || osHostname()).split('.')[0].toLowerCase();
  const directHosts = [
    'localhost',
    '127.0.0.1',
    ...(c.listen === 'loopback' ? [] : [...(c.hostname ? [c.hostname] : []), short, ...tailnet]),
    ...(c.listen === 'all' ? [...v4, osHostname().toLowerCase()] : []),
  ];
  c.directHosts = [...new Set(directHosts)];
  const sessions = new Sessions(join(home, '.pi/agent/sessions'), c.browseRoot);
  const pool = new Pool({ executable: c.piExecutable, idleMs: c.idleMinutes * 60000 });
  const server = httpService(sessions, pool, join(import.meta.dirname, '../web'), c);
  const handler = server.listeners('request')[0] as Parameters<typeof createServer>[1];
  const servers: (typeof server)[] = [];
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    for (const s of servers) {
      s.close();
      s.closeAllConnections();
    }
    await pool.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  for (const [i, addr] of binds.entries()) {
    const s = i === 0 ? server : createServer(handler);
    servers.push(s);
    s.on('error', async (e) => {
      console.error(`${addr}: ${e.message}`);
      process.exitCode = 1;
      await stop();
    });
    s.listen(c.port, addr, () => console.log(`pi-remote: 监听 ${addr}:${c.port}`));
  }
  if (c.listen === 'tailscale' && !tailnet.length)
    console.log('未发现 Tailscale 地址，仅监听本机；Tailscale 连上后请重启。');
  if (c.listen === 'tailscale' && tailnet.length) console.log(`手机访问：http://${short}:${c.port}`);
  if (c.listen === 'all') console.log('警告：监听全部网卡，同一局域网内的任何设备都能无鉴权访问。');
  if (c.requireIdentity && !c.login) console.log('未指定 login；仅允许本机直连。');
}
if (import.meta.main)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
