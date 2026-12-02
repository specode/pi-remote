import type { RecordData as R } from '../shared.ts';

export class EventBuffer {
  state: R = {};
  messages: R[] = [];
  streamingMessage: R | null = null;
  isRunning = false;
  onDialogExpired?: (id: string) => void;
  pending = new Map<string, { request: R; until: number }>();
  runningTools = new Map<string, { toolName: string; args: R; partialResult: R | null }>();
  statuses = new Map<string, string>();
  widgets = new Map<string, R>();
  externallyModified = false;
  exited: R | null = null;
  /** 终端里打开着的 ask_user_question 问卷：toolCallId -> 问题。 */
  asks = new Map<string, R>();
  /** 终端正在等用户在电脑上作答的其他对话框（只能在电脑上操作）。 */
  hostPrompt: R | null = null;
  /** 有终端在等这个 Worker 空闲后接手。 */
  takeover: R | null = null;

  accept(e: R) {
    switch (e.type) {
      case 'agent_start':
        this.isRunning = this.state.isStreaming = true;
        break;
      case 'agent_settled':
        this.runningTools.clear();
        this.streamingMessage = null;
        this.isRunning = this.state.isStreaming = false;
        break;
      case 'compaction_start':
        this.state.isCompacting = true;
        break;
      case 'compaction_end':
        this.state.isCompacting = false;
        break;
      case 'session_info_changed':
        this.state.sessionName = e.name;
        break;
      case 'thinking_level_changed':
        this.state.thinkingLevel = e.level;
        break;
      case 'model_changed':
        this.state.model = e.model;
        break;
      case 'ask_prompt':
        if (typeof e.toolCallId === 'string') this.asks.set(e.toolCallId, { toolCallId: e.toolCallId, questions: e.questions });
        break;
      case 'ask_closed':
        this.asks.delete(e.toolCallId);
        break;
      case 'host_prompt':
        this.hostPrompt = e.active ? { kind: e.kind, title: e.title } : null;
        break;
      case 'queue_update':
        this.state.pendingMessageCount = e.steering.length + e.followUp.length;
        break;
      case 'message_start':
        if (e.message.role === 'assistant')
          this.streamingMessage = { ...e.message, content: [...e.message.content] };
        break;
      case 'message_update':
        this.update(e);
        break;
      case 'message_end':
        if (e.message.role === 'assistant') this.streamingMessage = null;
        this.messages.push(e.message);
        this.state.messageCount = this.messages.length;
        break;
      case 'tool_execution_start':
        this.runningTools.set(e.toolCallId, { toolName: e.toolName, args: e.args, partialResult: null });
        break;
      case 'tool_execution_update': {
        const tool = this.runningTools.get(e.toolCallId);
        if (tool) this.runningTools.set(e.toolCallId, { ...tool, partialResult: e.partialResult ?? null });
        break;
      }
      case 'tool_execution_end':
        this.runningTools.delete(e.toolCallId);
        break;
      case 'extension_ui_request':
        if (['select', 'input', 'editor', 'confirm'].includes(e.method)) {
          this.pending.set(e.id, {
            request: e,
            until: e.timeout == null ? Infinity : Date.now() + e.timeout,
          });
        } else if (e.method === 'setStatus') {
          if (e.statusText == null) this.statuses.delete(e.statusKey);
          else this.statuses.set(e.statusKey, e.statusText);
        } else if (e.method === 'setWidget') {
          if (e.widgetLines == null) this.widgets.delete(e.widgetKey);
          else this.widgets.set(e.widgetKey, e);
        }
    }
  }

  // Only the final message_end is authoritative. Preserve incomplete serialized
  // tool arguments separately so a reconnect doesn't silently lose deltas.
  private update(e: R) {
    const m = this.streamingMessage,
      u = e.assistantMessageEvent;
    if (!m || !u) return;
    if (e.usage) m.usage = e.usage;
    const i = u.contentIndex,
      blocks = m.content;
    if (!Number.isInteger(i) || i < 0) return;
    switch (u.type) {
      case 'toolcall_start':
        blocks[i] = { type: 'toolCall', id: u.id, name: u.toolName, arguments: {}, partialArgs: '' };
        break;
      case 'toolcall_delta':
        if (blocks[i]) blocks[i].partialArgs += u.delta;
        break;
      case 'toolcall_end':
        blocks[i] = u.toolCall;
        break;
      default:
        for (const kind of ['text', 'thinking']) {
          if (u.type === kind + '_start') blocks[i] = { type: kind, [kind]: '' };
          if (u.type === kind + '_delta') {
            blocks[i] ??= { type: kind, [kind]: '' };
            blocks[i][kind] += u.delta;
          }
          if (u.type === kind + '_end') blocks[i] = { type: kind, [kind]: u.content };
        }
    }
  }

  prune() {
    const now = Date.now();
    for (const [id, d] of this.pending)
      if (d.until <= now) {
        this.pending.delete(id);
        this.onDialogExpired?.(id);
      }
  }

  snapshot(workerId: string, cwd: string, host: R = {}) {
    this.prune();
    return {
      host,
      workerId,
      cwd,
      sessionFile: this.state.sessionFile ?? null,
      sessionId: this.state.sessionId ?? null,
      state: this.state,
      messages: this.messages,
      streamingMessage: this.streamingMessage,
      isRunning: this.isRunning,
      pendingDialogs: [...this.pending.values()].map((d) => d.request),
      dialogDeadlines: Object.fromEntries(
        [...this.pending].filter(([, d]) => Number.isFinite(d.until)).map(([id, d]) => [id, new Date(d.until).toISOString()]),
      ),
      runningTools: Object.fromEntries(this.runningTools),
      statuses: Object.fromEntries(this.statuses),
      widgets: Object.fromEntries(this.widgets),
      exited: this.exited,
      externallyModified: this.externallyModified,
      asks: [...this.asks.values()],
      hostPrompt: this.hostPrompt,
      takeover: this.takeover,
    };
  }
}
