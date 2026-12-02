// 桥接服务：在本机 Unix socket 上等终端里的 pi（桥接扩展）连进来。
// 每条连接先发 bridge_hello 报告自己打开的会话，再由 Worker 池决定它能否成为宿主。
//
// 协议（JSON Lines，双向）：
//   终端 -> 服务  bridge_hello {v, pid, cwd, file, sessionId}  连接后第一条
//                bridge_ready                                获准后，确认内存里的会话与文件一致
//                bridge_bye {reason}                         即将断开；reason=reload 表示马上会重连
//                RPC 事件与 {type:'response', ...}            成为宿主之后
//   服务 -> 终端  bridge_blocked {reason, pid?}               暂不能接手（另一终端 / 手机端运行中）
//                bridge_granted                              可以接手
//                bridge_viewers {count}                      正在看这个会话的网页数
//                RPC 命令 {id, type, ...}                     成为宿主之后
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { chmod, mkdir, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { HttpError, Lines, type RecordData as R } from '../shared.ts';
import type { Pool } from '../workers/index.ts';
import type { Hello, TerminalHost, TerminalLink } from './terminal.ts';

export const PROTOCOL = 1;
export const defaultSocketPath = () =>
  process.env.PI_REMOTE_SOCKET || join(homedir(), '.config/pi-remote/bridge.sock');

function parseHello(r: R): Hello | null {
  const { pid, cwd, file, sessionId } = r;
  if (r.type !== 'bridge_hello' || r.v !== PROTOCOL) return null;
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return null;
  if (typeof file !== 'string' || !isAbsolute(file) || !file.endsWith('.jsonl')) return null;
  if (sessionId !== undefined && typeof sessionId !== 'string') return null;
  return { pid, cwd, file, sessionId };
}

class Link implements TerminalLink {
  hello!: Hello;
  host: TerminalHost | null = null;
  private state: 'new' | 'waiting' | 'granted' | 'host' | 'closed' = 'new';
  private lastBlock = '';
  private byeReason = '';
  private sock: Socket;
  private pool: Pool;
  private helloTimer: NodeJS.Timeout;

  constructor(sock: Socket, pool: Pool) {
    this.sock = sock;
    this.pool = pool;
    const lines = new Lines();
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      try {
        for (const line of lines.push(chunk)) if (line) this.onRecord(JSON.parse(line));
      } catch {
        this.close();
      }
    });
    sock.on('error', () => {});
    sock.on('close', () => this.onClose());
    this.helloTimer = setTimeout(() => this.close(), 10000);
  }
  private onRecord(r: R) {
    if (!r || typeof r !== 'object') throw Error('invalid record');
    if (this.state === 'new') {
      clearTimeout(this.helloTimer);
      const hello = parseHello(r);
      if (!hello) {
        void this.write({ type: 'bridge_error', message: '无法识别的桥接请求（扩展与 pi-remote 版本不一致？）' })
          .catch(() => {})
          .finally(() => this.close());
        return;
      }
      this.hello = hello;
      this.state = 'waiting';
      this.pool.requestTerminal(this);
      return;
    }
    if (r.type === 'bridge_bye') this.byeReason = typeof r.reason === 'string' ? r.reason : '';
    if (r.type === 'bridge_ready') {
      if (this.state !== 'granted') return;
      this.state = 'host';
      void this.pool.adoptTerminal(this);
      return;
    }
    this.host?.receive(r);
  }
  block(reason: 'terminal' | 'phone_running', pid?: number) {
    if (this.state !== 'waiting') return;
    const key = reason + ':' + (pid ?? '');
    if (key === this.lastBlock) return;
    this.lastBlock = key;
    this.write({ type: 'bridge_blocked', reason, ...(pid ? { pid } : {}) }).catch(() => {});
  }
  grant() {
    if (this.state !== 'waiting') return;
    this.state = 'granted';
    this.lastBlock = '';
    this.write({ type: 'bridge_granted' }).catch(() => {});
  }
  write(record: R) {
    if (this.sock.destroyed) return Promise.reject(new HttpError(410, '电脑终端已断开'));
    if (this.sock.writableLength > 16 * 1024 * 1024) return Promise.reject(new HttpError(429, '终端输入队列已满'));
    return new Promise<void>((ok, fail) =>
      this.sock.write(JSON.stringify(record) + '\n', (e) => (e ? fail(e) : ok())),
    );
  }
  close() {
    this.sock.destroy();
  }
  private onClose() {
    clearTimeout(this.helloTimer);
    const was = this.state;
    if (was === 'closed') return;
    this.state = 'closed';
    if (this.host) this.host.linkClosed();
    else if (was !== 'new') this.pool.dropTerminal(this, was === 'granted' && this.byeReason === 'reload');
  }
}

/** 检查 socket 是否有服务在监听（区分残留文件和另一个正在运行的 pi-remote）。 */
function alive(path: string) {
  return new Promise<boolean>((resolve) => {
    const s = createConnection(path);
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(false));
  });
}

export class BridgeServer {
  path: string;
  private pool: Pool;
  private server: Server | null = null;
  private sockets = new Set<Socket>();
  constructor(pool: Pool, path = defaultSocketPath()) {
    this.pool = pool;
    this.path = path;
  }
  /** 返回 false 表示已有另一个 pi-remote 在服务终端桥接。 */
  async listen() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    if (existsSync(this.path)) {
      if (await alive(this.path)) return false;
      await unlink(this.path).catch(() => {});
    }
    const server = createServer((sock) => {
      this.sockets.add(sock);
      sock.once('close', () => this.sockets.delete(sock));
      new Link(sock, this.pool);
    });
    await new Promise<void>((ok, fail) => {
      server.once('error', fail);
      server.listen(this.path, () => {
        server.off('error', fail);
        ok();
      });
    });
    await chmod(this.path, 0o600);
    this.server = server;
    return true;
  }
  async close() {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    await unlink(this.path).catch(() => {});
  }
}
