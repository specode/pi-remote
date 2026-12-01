import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { EventEmitter, once } from 'node:events';
import { EventBuffer } from '../buffer/index.ts';
import { Lines, HttpError, type RecordData as R } from '../shared.ts';
import { readModelSettings } from './model-settings.ts';
import { resolveScope } from './model-scope.ts';

export const commands = new Set(
  'prompt steer follow_up abort clear_queue get_state get_messages set_model get_available_models set_thinking_level get_available_thinking_levels compact set_session_name get_commands get_session_stats abort_retry'.split(
    ' ',
  ),
);
const readOnly = (type: string) => type.startsWith('get_');
const safeOnConflict = (type: string) =>
  readOnly(type) || ['abort', 'abort_retry', 'clear_queue'].includes(type);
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
};
type Pending = { type: string; resolve: (r: R) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export class Worker extends EventEmitter {
  id = randomUUID();
  created = new Date().toISOString();
  cwd: string;
  file: string | null;
  buf = new EventBuffer();
  proc: ChildProcessWithoutNullStreams;
  ready: Promise<void>;
  closed: Promise<void>;
  closing = false;
  clients = 0;
  idleSince = Date.now();
  private modelSettings: ReturnType<typeof readModelSettings>;
  private pending = new Map<string, Pending>();
  private stderr = '';
  private stamp: string | null;
  private mutations = 0;
  private graceMs: number;
  private initialized = false;
  private killTimer?: NodeJS.Timeout;
  private refreshPending = false;

  constructor(cwd: string, file: string | null, opts: Options) {
    super();
    this.cwd = cwd;
    this.file = file;
    this.modelSettings = readModelSettings(cwd);
    this.stamp = signature(file);
    this.graceMs = opts.graceMs ?? 5000;
    this.buf.onDialogExpired = (id) => this.emit('wire', 'worker', { type: 'dialog_resolved', id });
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith('PI_SUBAGENT_')),
    );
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
        this.closing = true;
        const exited = { code, signal, stderrTail: this.stderr };
        this.buf.exited = exited;
        this.buf.isRunning = false;
        this.buf.streamingMessage = null;
        this.buf.state.isStreaming = false;
        this.buf.state.isCompacting = false;
        this.buf.pending.clear();
        this.buf.runningTools.clear();
        this.idleSince = Date.now();
        for (const [id] of this.pending)
          this.fail(id, new HttpError(502, this.stderr.trim() || `Pi 已退出 (${signal ?? code})`));
        this.emit('wire', 'worker', { type: 'exited', ...exited });
        resolve();
      }),
    );
    this.ready = this.initialize(opts.startupMs ?? 60000);
  }

  private async initialize(timeout: number) {
    try {
      await once(this.proc, 'spawn'); // don't hide spawn ENOENT behind a premature stdin EPIPE
      const [s, m] = await Promise.all(
        ['get_state', 'get_messages'].map((type) => this.rpc({ type }, timeout)),
      );
      if (!s.success || !m.success) throw new HttpError(502, s.error || m.error || '读取会话失败');
      this.stamp = signature(this.file);
      this.initialized = true;
      this.idleSince = Date.now();
    } catch (e) {
      void this.stop();
      throw e;
    }
  }
  get busy() {
    return (
      (!this.initialized && !this.buf.exited) ||
      this.buf.isRunning ||
      !!this.buf.state.isCompacting ||
      this.mutations > 0 ||
      this.buf.pending.size > 0
    );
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
  private record(r: R) {
    if (r.type === 'response') {
      const q = this.pending.get(r.id);
      if (!q) return;
      if (
        r.command !== q.type ||
        typeof r.success !== 'boolean' ||
        (r.success && q.type === 'get_state' && (!r.data || typeof r.data !== 'object')) ||
        (r.success && q.type === 'get_messages' && !Array.isArray(r.data?.messages))
      ) {
        const error = new HttpError(502, 'Pi 返回了无效的 ' + q.type + ' 响应');
        this.fail(r.id, error);
        throw error;
      }
      clearTimeout(q.timer);
      this.pending.delete(r.id);
      if (!readOnly(q.type)) {
        this.mutations--;
        this.stamp = signature(this.file);
      }
      if (r.success) {
        const d = r.data;
        if (q.type === 'get_state') {
          this.buf.state = d;
          this.file = d.sessionFile ?? this.file;
          if (d.isStreaming) this.buf.isRunning = true; // only agent_settled clears it
        } else if (q.type === 'get_messages')
          this.buf.messages = d.messages.filter(
            (m: R) => m.role !== 'assistant' || m.stopReason !== 'pending',
          );
        else if (q.type === 'set_model') {
          this.buf.state.model = d;
          this.refresh();
        } else if (
          q.type === 'set_thinking_level' ||
          q.type === 'set_session_name' ||
          (q.type === 'prompt' && d?.disposition === 'handled')
        )
          this.refresh();
      }
      q.resolve(r);
      return;
    }
    const wasBusy = this.busy;
    this.buf.accept(r);
    if (wasBusy && !this.busy) {
      this.stamp = signature(this.file);
      this.idleSince = Date.now();
    }
    this.emit('wire', 'rpc', r);
    // Re-read Pi's selected/compacted history, never reconstruct branches from JSONL.
    if (r.type === 'agent_settled' || r.type === 'compaction_end') this.refresh();
  }
  private refresh() {
    if (this.refreshPending || this.closing) return;
    this.refreshPending = true;
    queueMicrotask(() => {
      this.refreshPending = false;
      if (!this.closing)
        void Promise.all(['get_messages', 'get_state'].map((type) => this.rpc({ type }))).catch(() => {});
    });
  }
  private fail(id: string, e: Error) {
    const q = this.pending.get(id);
    if (!q) return;
    this.pending.delete(id);
    clearTimeout(q.timer);
    if (!readOnly(q.type)) this.mutations--;
    q.reject(e);
  }
  private async write(record: R) {
    if (this.closing || this.proc.stdin.destroyed) throw new HttpError(410, 'Pi 已退出或正在关闭');
    if (this.proc.stdin.writableLength > 16 * 1024 * 1024) throw new HttpError(429, 'Pi 输入队列已满');
    await new Promise<void>((ok, fail) =>
      this.proc.stdin.write(JSON.stringify(record) + '\n', (err) => (err ? fail(err) : ok())),
    );
  }
  private rpc(
    cmd: R,
    timeout = cmd.type === 'compact' || cmd.type === 'prompt' ? 1800000 : 60000,
  ): Promise<R> {
    if (this.pending.size >= 128) return Promise.reject(new HttpError(429, '待处理命令太多'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        type: cmd.type,
        resolve,
        reject,
        timer: setTimeout(() => this.fail(id, new HttpError(504, `Pi ${cmd.type} 超时`)), timeout),
      });
      if (!readOnly(cmd.type)) this.mutations++;
      void this.write({ ...cmd, id }).catch((e) => this.fail(id, e));
    });
  }
  async modelChoices() {
    const [r, settings] = await Promise.all([
      this.command({ type: 'get_available_models' }),
      this.modelSettings,
    ]);
    if (!r.success || !Array.isArray(r.data?.models)) throw new HttpError(502, r.error || '读取模型列表失败');
    // Only send picker fields, not provider configuration or raw settings.
    const models = r.data.models.map(({ provider, id, name, input, reasoning }: R) => ({
      provider, id, name, input, reasoning,
    }));
    const scope = new Map(resolveScope(settings.patterns, models).map((m, i) => [m, i]));
    return {
      models: models.map(m => ({
        ...m,
        scopeIndex: scope.get(m) ?? null,
        isDefault: settings.defaultModel?.provider === m.provider && settings.defaultModel?.id === m.id,
      })),
    };
  }
  command(cmd: R) {
    if (!commands.has(cmd.type)) throw new HttpError(403, '不允许此 RPC 命令');
    if ('id' in cmd) throw new HttpError(400, '命令 ID 由服务端分配');
    this.inspectFile();
    this.idleSince = Date.now();
    if (this.buf.externallyModified && !safeOnConflict(cmd.type))
      throw new HttpError(409, '会话已被外部修改，请重新打开');
    return this.rpc(cmd);
  }
  async answer(body: R) {
    this.buf.prune();
    const dialog = this.buf.pending.get(body.id),
      d = dialog?.request;
    if (!d) throw new HttpError(409, '此对话框已失效');
    const keys = Object.keys(body).filter((k) => k !== 'id');
    if (
      keys.length !== 1 ||
      !(
        body.cancelled === true ||
        (d.method === 'confirm'
          ? typeof body.confirmed === 'boolean'
          : typeof body.value === 'string' && (d.method !== 'select' || d.options.includes(body.value)))
      )
    )
      throw new HttpError(400, '无效的对话框答复');
    this.buf.pending.delete(body.id);
    this.idleSince = Date.now();
    try {
      await this.write({ ...body, type: 'extension_ui_response' });
    } catch (e) {
      if (!this.closing && dialog) this.buf.pending.set(body.id, dialog);
      throw e;
    }
    this.emit('wire', 'worker', { type: 'dialog_resolved', id: body.id });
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

export class Pool {
  workers = new Map<string, Worker>();
  private options: Options;
  private timer: NodeJS.Timeout;
  private shuttingDown = false;
  constructor(opts: Options = {}) {
    this.options = opts;
    this.timer = setInterval(() => this.sweep(), opts.pollMs ?? 2000);
    this.timer.unref();
  }
  find(file: string) {
    return [...this.workers.values()].find((w) => w.file === file && !w.closing);
  }
  async open(cwd: string, file: string | null) {
    if (this.shuttingDown) throw new HttpError(503, '服务正在关闭');
    if (file) {
      const existing = this.find(file);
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
      const closing = [...this.workers.values()].find((w) => w.file === file && w.closing && !w.buf.exited);
      if (closing) {
        await closing.closed;
        return this.open(cwd, file);
      }
    }
    const w = new Worker(cwd, file, this.options);
    this.workers.set(w.id, w);
    await w.ready;
    return w;
  }
  get(id: string) {
    const w = this.workers.get(id);
    if (!w) throw new HttpError(404, 'Worker 不存在，请重新打开会话');
    return w;
  }
  private sweep() {
    const now = Date.now(),
      idle = this.options.idleMs ?? 900000;
    for (const [id, w] of this.workers) {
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
    await Promise.all([...this.workers.values()].map((w) => w.stop()));
  }
}
