// 终端宿主：用户在终端里运行的 pi，经桥接扩展（extension/）连到 pi-remote。
// 扩展说的是 RPC 协议的一个子集，所以这里只负责传输和生命周期，记录处理沿用 Host。
import { HttpError, type RecordData as R } from '../shared.ts';
import { Host } from '../workers/host.ts';

export type Hello = { pid: number; cwd: string; file: string; sessionId?: string };

/** 一条来自终端桥接扩展的连接（实现见 bridge/index.ts）。 */
export interface TerminalLink {
  hello: Hello;
  host: TerminalHost | null;
  /** 告诉终端暂时不能接手：另一个终端是宿主，或手机端正在运行。 */
  block(reason: 'terminal' | 'phone_running', pid?: number): void;
  /** 准许接手；终端核对会话文件后回复 bridge_ready，或先重新加载会话再重连。 */
  grant(): void;
  write(record: R): Promise<void>;
  close(): void;
}

export class TerminalHost extends Host {
  readonly kind = 'terminal' as const;
  pid: number;
  private link: TerminalLink;
  private byeReason = '';
  private resolveClosed!: () => void;

  constructor(link: TerminalLink) {
    super(link.hello.cwd, link.hello.file);
    this.link = link;
    this.pid = link.hello.pid;
    link.host = this;
    this.closed = new Promise((r) => (this.resolveClosed = r));
    this.ready = this.initialize(30000).catch((e) => {
      link.close();
      throw e;
    });
  }
  info() {
    return { kind: this.kind, pid: this.pid };
  }
  /** 终端发来的记录：RPC 响应、事件，或告别（说明断开原因）。 */
  receive(r: R) {
    if (r.type === 'bridge_bye') {
      this.byeReason = typeof r.reason === 'string' ? r.reason : '';
      return;
    }
    this.record(r);
  }
  /** 连接断开：终端退出、切换会话或重新加载。 */
  linkClosed() {
    if (this.closing && this.buf.exited) return;
    // reload：马上会重连；new/resume/fork：终端换到了别的会话；其余视为终端退出
    const reason =
      this.byeReason === 'reload'
        ? 'reload'
        : ['new', 'resume', 'fork'].includes(this.byeReason)
          ? 'terminal_switched'
          : 'terminal_closed';
    this.teardown();
    this.buf.exited = { code: null, signal: null, stderrTail: '' };
    this.failAll(new HttpError(502, '电脑终端已断开'));
    this.emit('wire', 'worker', { type: 'detached', reason });
    this.emit('gone', reason);
    this.resolveClosed();
  }
  protected send(record: R) {
    if (this.closing) return Promise.reject(new HttpError(410, '电脑终端已断开'));
    return this.link.write(record);
  }
  protected clientsChanged() {
    this.link.write({ type: 'bridge_viewers', count: this.clients }).catch(() => {});
  }
  stop() {
    this.link.close();
    return this.closed;
  }
  async reload() {
    if (this.busy) throw new HttpError(409, '运行中不能重新加载，请先中断');
    const r = await this.rpc({ type: 'reload' });
    if (!r.success) throw new HttpError(409, r.error || '重新加载失败');
  }
  async askAnswer(body: R) {
    const { toolCallId, answers, globalNote, cancel } = body;
    if (typeof toolCallId !== 'string') throw new HttpError(400, '缺少 toolCallId');
    if (!this.buf.asks.has(toolCallId)) throw new HttpError(409, '这组问题已经回答或已关闭');
    if (answers !== undefined && !Array.isArray(answers)) throw new HttpError(400, 'answers 必须是数组');
    if (globalNote !== undefined && typeof globalNote !== 'string') throw new HttpError(400, 'globalNote 必须是字符串');
    if (cancel !== undefined && typeof cancel !== 'boolean') throw new HttpError(400, 'cancel 必须是布尔值');
    const r = await this.rpc({ type: 'ask_answer', toolCallId, answers, globalNote, cancel });
    if (!r.success) throw new HttpError(400, r.error || '回答未被接受');
  }
}
