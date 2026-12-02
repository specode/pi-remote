import { createServer, type Server } from 'node:http';
import { execFileSync } from 'node:child_process';
import { hostname as osHostname, networkInterfaces } from 'node:os';

export type ListenConfig = {
  port: number;
  listen: string;
  hostname: string;
  extraListen?: string[];
  directHosts?: string[];
};
type Deps = { addresses?: typeof localAddresses; askName?: () => string; pollMs?: number };

export function localAddresses() {
  const v4 = Object.values(networkInterfaces())
    .flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal)
    .map((a) => a!.address);
  // Tailscale 使用 CGNAT 段 100.64.0.0/10。
  const tailnet = v4.filter((a) => {
    const [x, y] = a.split('.').map(Number);
    return x === 100 && y >= 64 && y <= 127;
  });
  return { v4, tailnet };
}

// 向 tailscale CLI 询问本机的 MagicDNS 名；失败返回空串。
export function magicDnsName() {
  try {
    const self = JSON.parse(
      execFileSync('tailscale', ['status', '--json'], {
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).toString(),
    ).Self;
    const name = String(self?.DNSName ?? '').replace(/\.$/, '').toLowerCase();
    if (/^(?:[a-z0-9-]+\.)+ts\.net$/.test(name)) return name;
  } catch {}
  return '';
}

// 按 c.listen 监听，并维护 c.hostname / c.directHosts（HTTP 层逐请求读取）。
// 开机自启时 Tailscale 往往晚于本服务就绪，所以启动时没有 tailnet 地址就轮询，
// 地址出现后补上监听和可接受的 Host，然后停止轮询。
export function listenAll(server: Server, c: ListenConfig, onFatal: () => void, deps: Deps = {}) {
  const { addresses = localAddresses, askName = magicDnsName, pollMs = 5000 } = deps;
  const handler = server.listeners('request')[0] as Parameters<typeof createServer>[1];
  const servers = new Map<string, Server>(),
    live = new Set<string>();
  let nameTries = 0,
    announced = false,
    timer: ReturnType<typeof setInterval> | undefined;
  const bind = (addr: string, late: boolean) => {
    const s = servers.size ? createServer(handler) : server;
    servers.set(addr, s);
    s.on('error', (e) => {
      console.error(`${addr}: ${e.message}`);
      if (!late) return onFatal();
      // 晚到的地址可能尚未就绪：丢弃，下一轮重试。
      servers.delete(addr);
      live.delete(addr);
      s.close(() => {});
    });
    s.listen(c.port, addr, () => {
      live.add(addr);
      console.log(`pi-remote: 监听 ${addr}:${(s.address() as { port: number }).port}`);
    });
  };
  const refresh = (first: boolean) => {
    const { v4, tailnet } = addresses();
    // 额外地址（如固定的局域网 IP）只在本机确实持有时才绑定，开机时网络未就绪也不会失败。
    const extra = c.listen === 'all' ? [] : (c.extraListen ?? []).filter((a) => v4.includes(a));
    if (!c.hostname && (first || tailnet.length) && nameTries < 12) {
      c.hostname = askName();
      if (tailnet.length) nameTries++;
    }
    const short = (c.hostname || osHostname()).split('.')[0].toLowerCase();
    c.directHosts = [
      ...new Set([
        'localhost',
        '127.0.0.1',
        ...(c.listen === 'loopback' ? [] : [...(c.hostname ? [c.hostname] : []), short, ...tailnet]),
        ...(c.listen === 'all' ? [...v4, osHostname().toLowerCase()] : (c.extraListen ?? [])),
      ]),
    ];
    const want =
      c.listen === 'all'
        ? ['0.0.0.0']
        : ['127.0.0.1', ...(c.listen === 'tailscale' ? tailnet : []), ...extra];
    for (const addr of want) if (!servers.has(addr)) bind(addr, !first);
    if (c.listen === 'tailscale' && tailnet.length && !announced) {
      announced = true;
      console.log(`手机访问：http://${short}:${c.port}`);
    }
    if (first && c.listen === 'tailscale' && !tailnet.length)
      console.log('未发现 Tailscale 地址，暂时仅监听本机；Tailscale 连上后会自动补上监听。');
    if (first)
      for (const a of c.extraListen ?? [])
        if (c.listen === 'all') console.log(`listen 为 all 时忽略 extraListen：${a}`);
        else if (!extra.includes(a)) console.log(`本机暂无地址 ${a}，出现后会自动监听。`);
    return (
      tailnet.length > 0 &&
      want.every((a) => live.has(a)) &&
      extra.length === (c.listen === 'all' ? 0 : (c.extraListen ?? []).length) &&
      (!!c.hostname || nameTries >= 12)
    );
  };
  if (!refresh(true))
    timer = setInterval(() => {
      if (refresh(false)) clearInterval(timer);
    }, pollMs);
  return {
    servers: () => [...servers.values()],
    close() {
      clearInterval(timer);
      for (const s of servers.values()) {
        s.close(() => {});
        s.closeAllConnections();
      }
    },
  };
}
