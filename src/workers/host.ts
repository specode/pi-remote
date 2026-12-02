// 会话宿主：某个会话当前唯一负责写入的 Pi 进程。两种实现共用这里的 RPC 记录处理：
//   Worker       pi-remote 自己启动的 `pi --mode rpc` 子进程（stdin/stdout）
//   TerminalHost 用户在终端里运行、装了桥接扩展的 `pi`（Unix socket）
// 两者对 HTTP 层暴露同一组接口，事件缓冲、SSE、前端都不区分来源。
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { EventBuffer } from '../buffer/index.ts';
import { HttpError, type RecordData as R } from '../shared.ts';
import { readModelSettings } from './model-settings.ts';
import { resolveScope } from './model-scope.ts';

export const commands = new Set(
  'prompt steer follow_up abort clear_queue get_state get_messages set_model get_available_models set_thinking_level get_available_thinking_levels compact set_session_name get_commands get_session_stats abort_retry get_last_assistant_text'.split(
    ' ',
  ),
);
export const readOnly = (type: string) => type.startsWith('get_');
const safeOnConflict = (type: string) =>
  readOnly(type) || ['abort', 'abort_retry', 'clear_queue'].includes(type);
type Pending = { type: string; resolve: (r: R) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export abstract class Host extends EventEmitter {
  abstract readonly kind: 'worker' | 'terminal';
  id = randomUUID();
  created = new Date().toISOString();
  cwd: string;
  file: string | null;
  buf = new EventBuffer();
  ready!: Promise<void>;
  closed!: Promise<void>;
  closing = false;
  clients = 0;
  idleSince = Date.now();
  protected initialized = false;
  private modelSettings: ReturnType<typeof readModelSettings>;
  private pending = new Map<string, Pending>();
  private mutations = 0;
  private refreshPending = false;

  constructor(cwd: string, file: string | null) {
    super();
    this.cwd = cwd;
    this.file = file;
    this.modelSettings = readModelSettings(cwd);
    this.buf.onDialogExpired = (id) => this.emit('wire', 'worker', { type: 'dialog_resolved', id });
  }

  /** 把一条 RPC 记录交给 Pi；失败时抛出 HttpError。 */
  protected abstract send(record: R): Promise<void>;
  abstract stop(): Promise<void>;
  /** 让 Pi 重新加载扩展、技能等资源；调用方随后重新打开会话。 */
  abstract reload(): Promise<void>;
  /** 写入成功后、运行结束后的钩子：Worker 用来更新外部修改检测的文件签名。 */
  protected afterWrite() {}
  inspectFile() {}
  info(): R {
    return { kind: this.kind };
  }
  attachClient() {
    this.clients++;
    this.clientsChanged();
  }
  detachClient() {
    this.clients--;
    this.idleSince = Date.now();
    this.clientsChanged();
  }
  protected clientsChanged() {}

  protected async initialize(timeout: number) {
    const [s, m] = await Promise.all(['get_state', 'get_messages'].map((type) => this.rpc({ type }, timeout)));
    if (!s.success || !m.success) throw new HttpError(502, s.error || m.error || '读取会话失败');
    this.afterWrite();
    this.initialized = true;
    this.idleSince = Date.now();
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

  /** 处理 Pi 发来的一条记录：命令响应或事件。 */
  protected record(r: R) {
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
        this.afterWrite();
      }
      if (r.success) {
        const d = r.data;
        if (q.type === 'get_state') {
          this.buf.state = d;
          this.file = d.sessionFile ?? this.file;
          if (d.isStreaming) this.buf.isRunning = true; // only agent_settled clears it
        } else if (q.type === 'get_messages')
          this.buf.messages = d.messages.filter((m: R) => m.role !== 'assistant' || m.stopReason !== 'pending');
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
      this.afterWrite();
      this.idleSince = Date.now();
    }
    this.emit('wire', 'rpc', r);
    if (wasBusy && !this.busy) this.emit('idle');
    // Re-read Pi's selected/compacted history, never reconstruct branches from JSONL.
    if (r.type === 'agent_settled' || r.type === 'compaction_end') this.refresh();
  }

  protected refresh() {
    if (this.refreshPending || this.closing) return;
    this.refreshPending = true;
    queueMicrotask(() => {
      this.refreshPending = false;
      if (!this.closing)
        void Promise.all(['get_messages', 'get_state'].map((type) => this.rpc({ type }))).catch(() => {});
    });
  }

  protected fail(id: string, e: Error) {
    const q = this.pending.get(id);
    if (!q) return;
    this.pending.delete(id);
    clearTimeout(q.timer);
    if (!readOnly(q.type)) this.mutations--;
    q.reject(e);
  }
  protected failAll(e: Error) {
    for (const [id] of this.pending) this.fail(id, e);
  }

  /** 宿主消失（进程退出或终端断开）后的共同清理。 */
  protected teardown() {
    this.closing = true;
    this.buf.isRunning = false;
    this.buf.streamingMessage = null;
    this.buf.state.isStreaming = false;
    this.buf.state.isCompacting = false;
    this.buf.pending.clear();
    this.buf.runningTools.clear();
    this.buf.asks.clear();
    this.buf.hostPrompt = null;
    this.idleSince = Date.now();
  }

  protected rpc(cmd: R, timeout = cmd.type === 'compact' || cmd.type === 'prompt' ? 1800000 : 60000): Promise<R> {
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
      void this.send({ ...cmd, id }).catch((e) => this.fail(id, e));
    });
  }

  async modelChoices() {
    const [r, settings] = await Promise.all([this.command({ type: 'get_available_models' }), this.modelSettings]);
    if (!r.success || !Array.isArray(r.data?.models)) throw new HttpError(502, r.error || '读取模型列表失败');
    // Only send picker fields, not provider configuration or raw settings.
    const models = r.data.models.map(({ provider, id, name, input, reasoning }: R) => ({
      provider,
      id,
      name,
      input,
      reasoning,
    }));
    const scope = new Map(resolveScope(settings.patterns, models).map((m, i) => [m, i]));
    return {
      models: models.map((m: R) => ({
        ...m,
        scopeIndex: scope.get(m) ?? null,
        isDefault: settings.defaultModel?.provider === m.provider && settings.defaultModel?.id === m.id,
      })),
    };
  }

  command(cmd: R) {
    if (!commands.has(cmd.type)) throw new HttpError(403, '不允许此 RPC 命令');
    if ('id' in cmd) throw new HttpError(400, '命令 ID 由服务端分配');
    if (this.closing) throw new HttpError(410, 'Pi 已退出或正在关闭');
    this.inspectFile();
    this.idleSince = Date.now();
    if (this.buf.externallyModified && !safeOnConflict(cmd.type))
      throw new HttpError(409, '会话已被外部修改，请重新打开');
    return this.rpc(cmd);
  }

  /** 回复 Pi 通过 extension_ui_request 发出的标准对话框（仅 RPC 子进程会发出）。 */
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
      await this.send({ ...body, type: 'extension_ui_response' });
    } catch (e) {
      if (!this.closing && dialog) this.buf.pending.set(body.id, dialog);
      throw e;
    }
    this.emit('wire', 'worker', { type: 'dialog_resolved', id: body.id });
  }

  /** 回答 ask_user_question 问卷；只有终端宿主支持（RPC 模式下问卷走标准对话框）。 */
  async askAnswer(_body: R): Promise<void> {
    throw new HttpError(409, '此会话的提问以普通对话框形式出现');
  }
}
