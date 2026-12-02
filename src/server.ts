import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { isIPv4 } from 'node:net';
import { readFile } from 'node:fs/promises';
import { Sessions } from './sessions/index.ts';
import { Pool } from './workers/index.ts';
import { httpService } from './http/index.ts';
import { listenAll } from './listen.ts';
import { BridgeServer } from './bridge/index.ts';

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
    extraListen: [] as string[],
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
    !Array.isArray(c.extraListen) ||
    !c.extraListen.every((a) => typeof a === 'string' && isIPv4(a)) ||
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
  const sessions = new Sessions(join(home, '.pi/agent/sessions'), c.browseRoot);
  const pool = new Pool({ executable: c.piExecutable, idleMs: c.idleMinutes * 60000 });
  const server = httpService(sessions, pool, join(import.meta.dirname, '../web'), c);
  const bridge = new BridgeServer(pool);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    listeners.close();
    await bridge.close();
    await pool.close();
  };
  const listeners = listenAll(server, c, async () => {
    process.exitCode = 1;
    await stop();
  });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (!(await bridge.listen())) console.log(`警告：${bridge.path} 已被另一个 pi-remote 占用，终端桥接未启用。`);
  } catch (e) {
    console.log('警告：终端桥接未启用：' + e.message);
  }
  if (c.extraListen.length && c.listen !== 'all')
    console.log(`警告：额外监听 ${c.extraListen.join('、')}，这些网络上的任何设备都能无鉴权访问。`);
  if (c.listen === 'all') console.log('警告：监听全部网卡，同一局域网内的任何设备都能无鉴权访问。');
  if (c.requireIdentity && !c.login) console.log('未指定 login；仅允许本机直连。');
}
if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const run =
    cmd === 'service'
      ? import('./service/index.ts').then((m) => m.service(rest))
      : cmd === 'extension'
        ? import('./bridge/install.ts').then((m) => m.extension(rest))
        : cmd
          ? Promise.reject(Error('用法：pi-remote [service <install|uninstall|status> | extension <install|uninstall|status>]'))
          : main();
  run.catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
