// Worker 池：会话文件 -> 当前宿主。一个会话同一时间只有一个宿主写入：
//   终端里装了桥接扩展的 pi（TerminalHost）优先；没有终端时由 pi-remote 启动 RPC 子进程（Worker）。
// 终端想接手一个 Worker 正在用的会话时，等 Worker 空闲后关掉它再交给终端（见 pump）。
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { statSync } from 'node:fs';
import { once } from 'node:events';
import { Lines, HttpError, type RecordData as R } from '../shared.ts';
import { Host } from './host.ts';
import { TerminalHost, type TerminalLink } from '../bridge/terminal.ts';

export { commands, Host } from './host.ts';
function signature(file: string | null) {
  if (!file) return null;
  try {
    const s = statSync(file);
    return `${s.ino}:${s.size}:${s.mtimeMs}`;
  } catch {
    return null;
  }
}
type Options = {
  executable?: string;
  prefix?: string[];
  idleMs?: number;
  pollMs?: number;
  graceMs?: number;
  startupMs?: number;
  claimMs?: number;
};

export class Worker extends Host {
  readonly kind = 'worker' as const;
  proc: ChildProcessWithoutNullStreams;
  private stderr = '';
  private stamp: string | null;
  private graceMs: number;
  private killTimer?: NodeJS.Timeout;
  private detached = false;

  constructor(cwd: string, file: string | null, opts: Options) {
    super(cwd, file);
    this.stamp = signature(file);
    this.graceMs = opts.graceMs ?? 5000;
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PI_SUBAGENT_')));
    env.PI_REMOTE_WORKER = '1'; // 桥接扩展在 pi-remote 自己的子进程里不工作
    this.proc = spawn(
      opts.executable ?? 'pi',
      [...(opts.prefix ?? []), '--mode', 'rpc', ...(file ? ['--session', file] : [])],
      { cwd, env, stdio: 'pipe' },
    );
    const p = this.proc,
      lines = new Lines();
    p.stderr.setEncoding('utf8').on('data', (s) => {
      this.stderr = (this.stderr + s).slice(-8192);
    });
    p.stdout.setEncoding('utf8').on('data', (chunk) => {
      try {
        for (const line of lines.push(chunk)) if (line) this.record(JSON.parse(line));
      } catch (e) {
        this.stderr = (this.stderr + '\n无效的 Pi RPC 输出：' + e.message).slice(-8192);
        void this.stop();
      }
    });
    p.stdin.on('error', () => {}); // write callbacks and close handle EPIPE
    p.on('error', (e) => {
      this.stderr = (this.stderr + '\n' + e.message).slice(-8192);
    });
    this.closed = new Promise((resolve) =>
      p.once('close', (code, signal) => {
        clearTimeout(this.killTimer);
        const exited = { code, signal, stderrTail: this.stderr };
        this.teardown();
        this.buf.exited = exited;
        this.failAll(new HttpError(502, this.stderr.trim() || `Pi 已退出 (${signal ?? code})`));
        // 交接或重新加载时页面已经收到 detached，会自行重新打开，不再显示“进程已退出”
        if (!this.detached) this.emit('wire', 'worker', { type: 'exited', ...exited });
        resolve();
      }),
    );
    this.ready = (async () => {
      try {
        await once(this.proc, 'spawn'); // don't hide spawn ENOENT behind a premature stdin EPIPE
        await this.initialize(opts.startupMs ?? 60000);
      } catch (e) {
        void this.stop();
        throw e;
      }
    })();
  }

  protected afterWrite() {
    this.stamp = signature(this.file);
  }
  inspectFile() {
    if (!this.initialized || this.closing || !this.file || this.buf.externallyModified) return;
    const stamp = signature(this.file);
    if (stamp !== this.stamp && !this.busy) {
      this.buf.externallyModified = true;
      this.emit('wire', 'worker', { type: 'externally_modified' });
    }
    this.stamp = stamp;
  }
  protected async send(record: R) {
    if (this.closing || this.proc.stdin.destroyed) throw new HttpError(410, 'Pi 已退出或正在关闭');
    if (this.proc.stdin.writableLength > 16 * 1024 * 1024) throw new HttpError(429, 'Pi 输入队列已满');
    await new Promise<void>((ok, fail) =>
      this.proc.stdin.write(JSON.stringify(record) + '\n', (err) => (err ? fail(err) : ok())),
    );
  }
  /** 关闭进程并通知页面重新打开（交给终端，或重启以重新加载资源）。 */
  detach(reason: 'handover' | 'reload') {
    if (!this.detached) {
      this.detached = true;
      this.emit('wire', 'worker', { type: 'detached', reason });
    }
    return this.stop();
  }
  async reload() {
    if (this.busy) throw new HttpError(409, '运行中不能重新加载，请先中断');
    await this.detach('reload');
  }
  stop() {
    if (!this.closing) {
      this.closing = true;
      this.proc.stdin.end();
      this.killTimer = setTimeout(() => {
        this.proc.kill('SIGTERM');
        this.killTimer = setTimeout(() => this.proc.kill('SIGKILL'), this.graceMs);
      }, this.graceMs);
    }
    return this.closed;
  }
}

type Claim = { promise: Promise<Host | null>; resolve: (h: Host | null) => void; timer: NodeJS.Timeout };

export class Pool {
  workers = new Map<string, Host>();
  private options: Options;
  private timer: NodeJS.Timeout;
  private shuttingDown = false;
  /** 想成为宿主、正在排队的终端连接（按会话文件）。 */
  private waiting = new Map<string, TerminalLink[]>();
  /** 会话即将由终端接手：这段时间里打开该会话的请求等终端就绪，而不是另起 Worker。 */
  private claims = new Map<string, Claim>();
  constructor(opts: Options = {}) {
    this.options = opts;
    this.timer = setInterval(() => this.sweep(), opts.pollMs ?? 2000);
    this.timer.unref();
  }
  private live(file: string) {
    return [...this.workers.values()].filter((w) => w.file === file && !w.closing);
  }
  private terminal(file: string) {
    return this.live(file).find((w): w is TerminalHost => w instanceof TerminalHost);
  }
  private worker(file: string) {
    return this.live(file).find((w): w is Worker => w instanceof Worker);
  }
  find(file: string): Host | undefined {
    return this.terminal(file) ?? this.worker(file);
  }
  async open(cwd: string, file: string | null): Promise<Host> {
    if (this.shuttingDown) throw new HttpError(503, '服务正在关闭');
    if (file) {
      const t = this.terminal(file);
      if (t) {
        await t.ready;
        t.idleSince = Date.now();
        return t;
      }
      const existing = this.worker(file);
      existing?.inspectFile();
      if (existing?.buf.externallyModified) {
        if (existing.busy) throw new HttpError(409, '请先中断当前运行');
        await existing.stop();
        return this.open(cwd, file);
      }
      if (existing) {
        await existing.ready;
        existing.idleSince = Date.now();
        return existing;
      }
      const claim = this.claims.get(file);
      if (claim) {
        await claim.promise;
        return this.open(cwd, file);
      }
      const closing = [...this.workers.values()].find(
        (w) => w instanceof Worker && w.file === file && w.closing && !w.buf.exited,
      );
      if (closing) {
        await closing.closed;
        return this.open(cwd, file);
      }
    }
    const w = new Worker(cwd, file, this.options);
    this.workers.set(w.id, w);
    w.on('idle', () => w.file && this.waiting.has(w.file) && this.pump(w.file));
    await w.ready;
    return w;
  }
  get(id: string) {
    const w = this.workers.get(id);
    if (!w) throw new HttpError(404, 'Worker 不存在，请重新打开会话');
    return w;
  }

  // ---------- 终端宿主 ----------

  private claim(file: string) {
    if (this.claims.has(file)) return;
    let resolve!: (h: Host | null) => void;
    const promise = new Promise<Host | null>((r) => (resolve = r));
    const timer = setTimeout(() => this.settle(file, null), this.options.claimMs ?? 30000);
    timer.unref();
    this.claims.set(file, { promise, resolve, timer });
  }
  private settle(file: string, host: Host | null) {
    const c = this.claims.get(file);
    if (!c) return;
    clearTimeout(c.timer);
    this.claims.delete(file);
    c.resolve(host);
  }
  /** 终端连上并报告了会话文件：排队，能接手时由 pump 授权。 */
  requestTerminal(link: TerminalLink) {
    if (this.shuttingDown) return link.close();
    const file = link.hello.file,
      q = this.waiting.get(file) ?? [];
    q.push(link);
    this.waiting.set(file, q);
    this.pump(file);
  }
  /** 尚未成为宿主的终端断开。获准后为重新加载而断开的，保留认领等它重连。 */
  dropTerminal(link: TerminalLink, reloading = false) {
    const file = link.hello.file,
      q = this.waiting.get(file)?.filter((l) => l !== link);
    if (q?.length) this.waiting.set(file, q);
    else this.waiting.delete(file);
    if (!reloading && !q?.length) this.settle(file, null);
    this.pump(file);
  }
  /** 会话正等终端接手时，返回等待结果；否则返回 null。 */
  claimed(file: string) {
    return this.claims.get(file)?.promise ?? null;
  }
  /** 获准的终端已核对好会话内容，正式成为宿主。 */
  async adoptTerminal(link: TerminalLink) {
    const file = link.hello.file;
    if (this.shuttingDown || this.find(file)) return link.close();
    const h = new TerminalHost(link);
    this.workers.set(h.id, h);
    h.once('gone', (reason: string) => {
      this.workers.delete(h.id);
      // 终端重新加载会话（/reload 或交接后的同步）会马上重连，这期间打开会话的请求等它回来
      if (reason === 'reload' && !this.shuttingDown) this.claim(file);
      this.pump(file);
    });
    try {
      await h.ready;
      this.settle(file, h);
    } catch {
      link.close();
    }
    this.pump(file);
  }
  private pump(file: string) {
    const q = this.waiting.get(file) ?? [];
    const w = this.worker(file);
    if (!q.length) {
      this.waiting.delete(file);
      if (w?.buf.takeover) {
        w.buf.takeover = null;
        w.emit('wire', 'worker', { type: 'takeover', takeover: null });
      }
      return;
    }
    const t = this.terminal(file);
    if (t) {
      for (const l of q) l.block('terminal', t.pid);
      return;
    }
    if (w) {
      if (w.busy) {
        if (!w.buf.takeover) {
          w.buf.takeover = { pid: q[0].hello.pid };
          w.emit('wire', 'worker', { type: 'takeover', takeover: w.buf.takeover });
        }
        for (const l of q) l.block('phone_running');
        return;
      }
      this.claim(file);
      void w.detach('handover').then(() => this.pump(file));
      return;
    }
    const closing = [...this.workers.values()].find(
      (x) => x instanceof Worker && x.file === file && x.closing && !x.buf.exited,
    );
    if (closing) return void closing.closed.then(() => this.pump(file));
    const [first, ...rest] = q;
    this.waiting.set(file, rest);
    if (!rest.length) this.waiting.delete(file);
    for (const l of rest) l.block('terminal', first.hello.pid);
    this.claim(file);
    first.grant();
  }

  private sweep() {
    const now = Date.now(),
      idle = this.options.idleMs ?? 900000;
    for (const file of [...this.waiting.keys()]) this.pump(file);
    for (const [id, w] of this.workers) {
      if (!(w instanceof Worker)) continue; // 终端宿主随终端进程存亡
      w.buf.prune();
      w.inspectFile();
      if (w.clients || w.busy) {
        w.idleSince = now;
        continue;
      }
      if (now - w.idleSince < idle) continue;
      if (w.buf.exited) this.workers.delete(id);
      else if (!w.closing) void w.stop();
    }
  }
  async close() {
    this.shuttingDown = true;
    clearInterval(this.timer);
    for (const file of [...this.claims.keys()]) this.settle(file, null);
    for (const q of this.waiting.values()) for (const l of q) l.close();
    this.waiting.clear();
    await Promise.all([...this.workers.values()].map((w) => w.stop()));
  }
}
