// 终端一侧的连接与角色：
//   connecting  正在连 pi-remote（没运行就每隔几秒重试，不打扰终端）
//   waiting     已报告会话，等服务端答复
//   blocked     暂不能接手（会话正在手机上运行，或已在另一个终端打开）；终端输入暂停
//   host        本终端是会话的唯一写入方，手机通过 pi-remote 附着
// 获准接手时先核对会话文件：如果期间别的进程（手机端的后台进程）写过，就重新载入会话再连。
import { connect, type Socket } from 'node:net';
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { QueueTracker, handleCommand, messageText, toWireEvent, type BridgeState } from './rpc.ts';

type R = Record<string, any>;
export const PROTOCOL = 1;
export const socketPath = (env = process.env) =>
  env.PI_REMOTE_SOCKET || join(homedir(), '.config/pi-remote/bridge.sock');

/** pi-remote 自己启动的 RPC 子进程、子代理进程里不工作。 */
export function inert(env = process.env) {
  return env.PI_REMOTE_WORKER === '1' || Object.keys(env).some((k) => k.startsWith('PI_SUBAGENT_'));
}

/** 读会话文件最后一行（文件可能很大，从尾部按块往前读）。 */
export function lastLine(file: string) {
  const fd = openSync(file, 'r');
  try {
    let pos = fstatSync(fd).size,
      tail = Buffer.alloc(0);
    while (pos > 0) {
      const n = Math.min(65536, pos);
      pos -= n;
      const chunk = Buffer.alloc(n);
      readSync(fd, chunk, 0, n, pos);
      tail = Buffer.concat([chunk, tail]);
      const text = tail.toString('utf8').replace(/\s+$/, '');
      const i = text.lastIndexOf('\n');
      if (i >= 0) return text.slice(i + 1);
      if (pos === 0) return text;
    }
    return '';
  } finally {
    closeSync(fd);
  }
}

/** 会话文件里有本进程不知道的条目，说明别的进程追加过。 */
export function fileChangedElsewhere(ctx: any) {
  const sm = ctx.sessionManager,
    file = sm.getSessionFile();
  if (!file || !existsSync(file)) return false;
  let last: R;
  try {
    last = JSON.parse(lastLine(file));
  } catch {
    return false;
  }
  if (!last || last.type === 'session' || typeof last.id !== 'string') return false;
  return !sm.getEntries().some((e: R) => e.id === last.id);
}

const FORWARDED = [
  'agent_start',
  'agent_settled',
  'message_start',
  'message_update',
  'message_end',
  'tool_execution_start',
  'tool_execution_update',
  'tool_execution_end',
  'session_info_changed',
  'thinking_level_select',
  'model_select',
  'ui_prompt_start',
  'ui_prompt_end',
];

export class Bridge implements BridgeState {
  pi: any;
  ctx: any = null;
  queue = new QueueTracker();
  compacting = false;
  askResults = new Map<string, (r: R) => void>();
  role: 'off' | 'connecting' | 'waiting' | 'blocked' | 'host' = 'off';
  blocked: R | null = null;
  viewers = 0;
  enabled = true;
  private path: string;
  private retryMs: number;
  private sock: Socket | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private replacing = false;
  private asks = new Map<string, R>();
  private hostPrompt: R | null = null;
  private unsubscribe: Array<() => void> = [];

  constructor(pi: any, opts: { socketPath?: string; retryMs?: number } = {}) {
    this.pi = pi;
    this.path = opts.socketPath ?? socketPath();
    this.retryMs = opts.retryMs ?? 3000;
    pi.on('session_start', (_ev: R, ctx: any) => {
      if (ctx.mode !== 'tui') return;
      // 会话替换后 Pi 可能复用同一实例：恢复初始状态
      this.ctx = ctx;
      this.stopped = false;
      this.replacing = false;
      this.compacting = false;
      this.queue = new QueueTracker();
      this.asks.clear();
      this.hostPrompt = null;
      this.listenAsk();
      this.connect();
    });
    pi.on('session_shutdown', (ev: R, ctx: any) => this.shutdown(ev.reason, ctx));
    for (const name of FORWARDED)
      pi.on(name, (ev: R, ctx: any) => {
        if (ctx) this.ctx = ctx;
        this.onEvent(ev);
      });
    pi.on('session_before_compact', (ev: R) => {
      this.compacting = true;
      this.forward(toWireEvent(ev));
    });
    for (const name of ['session_compact', 'session_compact_failed'])
      pi.on(name, (ev: R) => {
        this.compacting = false;
        this.forward(toWireEvent(ev));
      });
    pi.on('input', (ev: R, ctx: any) => this.onInput(ev, ctx));
    pi.registerCommand('remote', {
      description: 'pi-remote 手机协同：查看状态；/remote off 脱离，/remote on 恢复',
      handler: (args: string, ctx: any) => this.command(String(args ?? '').trim(), ctx),
    });
  }

  // ---------- 事件 ----------

  private onEvent(ev: R) {
    if (ev.type === 'message_start' && ev.message?.role === 'user' && this.queue.consume(messageText(ev.message.content)))
      this.forward(this.queue.event());
    if (ev.type === 'agent_settled' && this.queue.clear()) this.forward(this.queue.event());
    if (ev.type === 'ui_prompt_start') this.hostPrompt = toWireEvent(ev);
    if (ev.type === 'ui_prompt_end') this.hostPrompt = null;
    this.forward(toWireEvent(ev));
  }

  private onInput(ev: R, ctx: any) {
    if (ev.source === 'interactive' && (this.role === 'blocked' || this.replacing)) {
      ctx.ui.notify(this.blockedText()[0], 'warning');
      // 把没发出去的内容放回输入框，交接后可以直接再发
      setTimeout(() => ctx.ui.setEditorText?.(ev.text), 0);
      return { action: 'handled' };
    }
    if (ev.streamingBehavior === 'steer' || ev.streamingBehavior === 'followUp') {
      this.queue.add(ev.streamingBehavior, ev.text);
      this.forward(this.queue.event());
    }
    return undefined;
  }

  /** ask_user_question 扩展的公开事件：问卷打开/关闭，以及外部回答的结果。 */
  private listenAsk() {
    if (this.unsubscribe.length || !this.pi.events) return;
    const on = (channel: string, fn: (d: R) => void) => {
      const off = this.pi.events.on(channel, (d: unknown) => fn((d ?? {}) as R));
      if (typeof off === 'function') this.unsubscribe.push(off);
    };
    on('rpiv:ask-user:prompt', (d) => {
      if (typeof d.toolCallId !== 'string') return;
      const ev = { type: 'ask_prompt', toolCallId: d.toolCallId, questions: d.questions };
      this.asks.set(d.toolCallId, ev);
      this.forward(ev);
    });
    on('rpiv:ask-user:blocked', (d) => {
      if (d.active !== false || typeof d.toolCallId !== 'string') return;
      if (this.asks.delete(d.toolCallId)) this.forward({ type: 'ask_closed', toolCallId: d.toolCallId });
    });
    on('rpiv:ask-user:answer-result', (d) => {
      if (typeof d.requestId === 'string') this.askResults.get(d.requestId)?.(d);
    });
  }

  private forward(ev: R | null) {
    if (ev && this.role === 'host') this.send(ev);
  }

  // ---------- 连接 ----------

  private connect() {
    if (!this.enabled || this.stopped || this.sock || !this.ctx) return;
    const file = this.ctx.sessionManager.getSessionFile();
    if (!file) return; // --no-session：没有可共享的会话
    const sock = connect(this.path);
    this.sock = sock;
    this.role = 'connecting';
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('connect', () => {
      this.role = 'waiting';
      this.send({
        type: 'bridge_hello',
        v: PROTOCOL,
        pid: process.pid,
        cwd: this.ctx.sessionManager.getCwd?.() ?? this.ctx.cwd,
        file,
        sessionId: this.ctx.sessionManager.getSessionId(),
      });
    });
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          this.onMessage(JSON.parse(line));
        } catch {}
      }
    });
    sock.on('error', () => {});
    sock.on('close', () => {
      if (this.sock !== sock) return;
      this.sock = null;
      this.role = 'off';
      this.blocked = null;
      this.viewers = 0;
      this.updateUi();
      this.scheduleRetry();
    });
  }

  private scheduleRetry() {
    if (!this.enabled || this.stopped || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, this.retryMs);
    this.retryTimer.unref?.();
  }

  private send(r: R) {
    const s = this.sock;
    if (!s || s.destroyed) return;
    if (s.writableLength > 32 * 1024 * 1024) return void s.destroy(); // 服务端卡住：断开，稍后重连
    try {
      s.write(JSON.stringify(r) + '\n');
    } catch {}
  }

  private onMessage(m: R) {
    switch (m.type) {
      case 'bridge_blocked':
        this.role = 'blocked';
        this.blocked = m;
        this.updateUi();
        return;
      case 'bridge_granted':
        if (fileChangedElsewhere(this.ctx)) {
          // 手机端写过这个会话：重新载入后以新状态重连（新的扩展实例会再次 hello）
          this.replacing = true;
          this.ctx.ui.notify('pi-remote：正在载入手机端的新内容…', 'info');
          this.pi.sendUserMessage('/remote __sync', { expandPromptTemplates: true });
        } else this.becomeHost();
        return;
      case 'bridge_viewers':
        this.viewers = Number(m.count) || 0;
        this.updateUi();
        return;
      case 'bridge_error':
        this.enabled = false;
        this.ctx?.ui.notify('pi-remote：' + (m.message || '连接被拒绝'), 'error');
        this.sock?.destroy();
        return;
    }
    if (typeof m.id === 'string' && typeof m.type === 'string' && this.role === 'host') void this.handle(m);
  }

  private becomeHost() {
    this.role = 'host';
    this.blocked = null;
    this.send({ type: 'bridge_ready' });
    // 补发连上之前已经存在的状态
    if (this.queue.size) this.send(this.queue.event());
    for (const ev of this.asks.values()) this.send(ev);
    if (this.hostPrompt) this.send(this.hostPrompt);
    this.updateUi();
  }

  private async handle(cmd: R) {
    try {
      const data = await handleCommand(this, cmd);
      this.send({ type: 'response', id: cmd.id, command: cmd.type, success: true, ...(data === undefined ? {} : { data }) });
    } catch (e) {
      this.send({ type: 'response', id: cmd.id, command: cmd.type, success: false, error: String(e?.message ?? e) });
    }
  }

  requestReload() {
    this.replacing = true;
    setTimeout(() => this.pi.sendUserMessage('/remote __reload', { expandPromptTemplates: true }), 0);
  }

  private shutdown(reason: string, ctx: any) {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    for (const off of this.unsubscribe.splice(0)) off();
    const sock = this.sock;
    if (sock) {
      this.send({ type: 'bridge_bye', reason: this.replacing || reason === 'reload' ? 'reload' : reason });
      this.sock = null;
      sock.end();
    }
    this.role = 'off';
    if (ctx?.hasUI) {
      ctx.ui.setStatus('pi-remote', undefined);
      ctx.ui.setWidget('pi-remote', undefined);
    }
  }

  // ---------- 终端界面 ----------

  private blockedText() {
    if (this.replacing) return ['pi-remote：正在载入会话的最新内容，请稍候。'];
    if (this.blocked?.reason === 'phone_running')
      return [
        'pi-remote：这个会话正在手机上运行，本轮结束后自动交给这个终端。',
        '在此之前终端输入暂停；交接时会自动载入手机端的新内容。',
      ];
    return [
      `pi-remote：这个会话已在另一个终端${this.blocked?.pid ? `（pid ${this.blocked.pid}）` : ''}打开。`,
      '为避免会话分叉，这里的输入已暂停；那个终端关闭后自动接手，或执行 /remote off 脱离协同。',
    ];
  }

  private updateUi() {
    const ui = this.ctx?.hasUI ? this.ctx.ui : null;
    if (!ui) return;
    // ⇄ 已协同；⇄ N 有 N 个页面在看；⇄ ‖ 输入暂停、等待接手。PI_REMOTE_ICON 可换成别的字形（如 Nerd Font）。
    const icon = process.env.PI_REMOTE_ICON || '⇄';
    const text =
      this.role === 'host' ? (this.viewers ? `${icon} ${this.viewers}` : icon) : this.role === 'blocked' ? `${icon} ‖` : undefined;
    const color = this.role === 'blocked' ? 'warning' : 'accent';
    ui.setStatus('pi-remote', text && ui.theme?.fg ? ui.theme.fg(color, text) : text);
    ui.setWidget('pi-remote', this.role === 'blocked' ? this.blockedText() : undefined);
  }

  private async command(args: string, ctx: any) {
    if (args === '__sync') {
      const file = ctx.sessionManager.getSessionFile();
      if (file) await ctx.switchSession(file);
      return;
    }
    if (args === '__reload') return void (await ctx.reload());
    if (args === 'off') {
      this.enabled = false;
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this.sock?.destroy();
      this.role = 'off';
      this.updateUi();
      return ctx.ui.notify('pi-remote：已脱离协同，本终端不再与手机同步。/remote on 恢复。', 'info');
    }
    if (args === 'on') {
      this.enabled = true;
      this.connect();
      return ctx.ui.notify('pi-remote：正在连接…', 'info');
    }
    const text = !this.enabled
      ? '已脱离协同（/remote on 恢复）'
      : this.role === 'host'
        ? `已连接，本终端是会话的写入方；${this.viewers ? `${this.viewers} 个页面正在查看` : '目前没有页面在查看'}`
        : this.role === 'blocked'
          ? this.blockedText()[0]
          : `未连接（pi-remote 未运行？socket：${this.path}）`;
    ctx.ui.notify('pi-remote：' + text, 'info');
  }
}
