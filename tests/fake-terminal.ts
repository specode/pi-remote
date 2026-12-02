// Fixture: 用假的扩展 API 运行真正的桥接扩展（extension/bridge.ts），模拟终端里的 pi。
import { appendFileSync, readFileSync, existsSync } from 'node:fs';
import { Bridge } from '../extension/bridge.ts';

type R = Record<string, any>;
export class FakeTerminal {
  handlers = new Map<string, Array<(ev: R, ctx: any) => any>>();
  commands = new Map<string, R>();
  bus = new Map<string, Set<(d: unknown) => void>>();
  sent: R[] = [];
  notes: string[] = [];
  status: string | undefined;
  widget: string[] | undefined;
  idle = true;
  name: string | undefined;
  level = 'off';
  entries: R[] = [];
  bridge: Bridge;
  ctx: any;
  file: string;
  cwd: string;
  constructor(cwd: string, file: string, socketPath: string) {
    this.cwd = cwd;
    this.file = file;
    this.loadEntries();
    const t = this;
    const pi = {
      on: (n: string, f: any) => (t.handlers.get(n) ?? t.handlers.set(n, []).get(n)!).push(f),
      registerCommand: (n: string, o: R) => t.commands.set(n, o),
      sendUserMessage(content: any, opts: R = {}) {
        t.sent.push({ content, opts });
        if (typeof content === 'string' && content.startsWith('/remote '))
          void t.commands.get('remote')!.handler(content.slice(8), t.ctx);
      },
      getThinkingLevel: () => t.level,
      setThinkingLevel: (l: string) => (t.level = l),
      getSessionName: () => t.name,
      setSessionName: (n: string) => (t.name = n),
      setModel: async () => true,
      getCommands: () => [
        { name: 'fast', description: '快速模式', source: 'extension' },
        { name: 'remote', description: '', source: 'extension' },
      ],
      events: {
        on: (c: string, f: any) => {
          const set = t.bus.get(c) ?? t.bus.set(c, new Set()).get(c)!;
          set.add(f);
          return () => set.delete(f);
        },
        emit: (c: string, d: unknown) => t.bus.get(c)?.forEach((f) => f(d)),
      },
    };
    this.ctx = {
      mode: 'tui',
      hasUI: true,
      cwd,
      isIdle: () => t.idle,
      abort: () => {},
      model: { provider: 'a', id: 'one', name: 'First', reasoning: false },
      getContextUsage: () => undefined,
      ui: {
        notify: (m: string) => t.notes.push(m),
        setStatus: (_k: string, v: string | undefined) => (t.status = v),
        setWidget: (_k: string, v: string[] | undefined) => (t.widget = v),
      },
      modelRegistry: { getAvailable: () => [{ provider: 'a', id: 'one', name: 'First' }] },
      sessionManager: {
        getSessionFile: () => t.file,
        getSessionId: () => 'term-session',
        getCwd: () => t.cwd,
        getEntries: () => t.entries,
        buildSessionProjection: () => ({ messages: t.entries.filter((e) => e.type === 'message').map((e) => e.message) }),
      },
      switchSession: async () => {
        t.emit('session_shutdown', { reason: 'resume' });
        t.loadEntries();
        t.emit('session_start', { reason: 'resume' });
      },
      reload: async () => {
        t.emit('session_shutdown', { reason: 'reload' });
        t.emit('session_start', { reason: 'reload' });
      },
    };
    this.bridge = new Bridge(pi, { socketPath, retryMs: 50 });
  }
  loadEntries() {
    this.entries = existsSync(this.file)
      ? readFileSync(this.file, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .filter((e) => e.type !== 'session')
      : [];
  }
  emit(name: string, ev: R = {}) {
    return (this.handlers.get(name) ?? []).map((f) => f({ type: name, ...ev }, this.ctx));
  }
  start() {
    this.emit('session_start', { reason: 'startup' });
  }
  quit() {
    this.emit('session_shutdown', { reason: 'quit' });
  }
  /** 模拟一轮回复，并像 Pi 一样把消息写进会话文件。 */
  reply(text: string) {
    const msg = { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' };
    const entry = { type: 'message', id: 'e' + (this.entries.length + 1), message: msg };
    this.entries.push(entry);
    appendFileSync(this.file, JSON.stringify(entry) + '\n');
    this.idle = false;
    this.emit('agent_start');
    this.emit('message_start', { message: { ...msg, content: [] } });
    this.emit('message_update', {
      message: msg,
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text, partial: msg },
    });
    this.emit('message_end', { message: msg });
    this.idle = true;
    this.emit('agent_settled', { aborted: false });
  }
}
