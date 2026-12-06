// 对话状态：由 snapshot 整体重建，再按 rpc / worker 事件增量推进。
// 纯函数、无依赖（不引用 DOM 或 vendor），便于在 Node 里单测。
// 所有函数都返回新对象，不原地修改传入的 state。

const DIALOG_METHODS = new Set(['select', 'confirm', 'input', 'editor']);

const isAsk = (a) => a && typeof a.toolCallId === 'string' && Array.isArray(a.questions);

export function isDialogRequest(req) {
  return req && req.type === 'extension_ui_request' && DIALOG_METHODS.has(req.method);
}

export function emptyChatState() {
  return {
    ready: false, // 是否已收到过 snapshot
    workerId: null,
    cwd: null,
    sessionFile: null,
    sessionId: null,
    session: {}, // get_state 的 data
    messages: [], // 已完成的消息
    streaming: null, // 正在生成的助手消息
    isRunning: false,
    dialogs: [], // 未作答的 extension_ui_request（select/confirm/input/editor）
    statuses: {}, // statusKey -> text
    widgets: {}, // widgetKey -> setWidget 请求
    exited: null,
    externallyModified: false,
    tools: {}, // toolCallId -> 实时执行状态（快照的 runningTools + 本次连接收到的事件）
    dialogDeadlines: {}, // dialogId -> 截止时间（毫秒时间戳），来自快照
    queue: { steering: [], followUp: [] },
    retry: null, // 自动重试信息
    compaction: null, // 正在进行的压缩 { reason }
    host: { kind: 'worker' }, // 会话宿主：worker（pi-remote 的后台进程）或 terminal（电脑终端里的 pi）
    asks: [], // 终端里打开的 ask_user_question 问卷 { toolCallId, questions }
    hostPrompt: null, // 终端里等待作答的其他对话框 { kind, title }，只能在电脑上操作
    takeover: null, // 有电脑终端在等后台进程空闲后接手 { pid }
    detached: null, // 宿主已离开（交给终端 / 终端退出 / 重新加载），页面会自动重新打开 { reason }
  };
}

export function fromSnapshot(snap) {
  const s = emptyChatState();
  const dialogs = (snap.pendingDialogs || []).filter(isDialogRequest);
  const session = snap.state || {};
  return {
    ...s,
    ready: true,
    workerId: snap.workerId ?? null,
    cwd: snap.cwd ?? null,
    sessionFile: snap.sessionFile ?? session.sessionFile ?? null,
    sessionId: snap.sessionId ?? session.sessionId ?? null,
    session,
    messages: Array.isArray(snap.messages) ? snap.messages : [],
    streaming: snap.streamingMessage ? cloneMessage(snap.streamingMessage) : null,
    isRunning: !!snap.isRunning,
    dialogs,
    statuses: { ...(snap.statuses || {}) },
    widgets: { ...(snap.widgets || {}) },
    exited: snap.exited || null,
    externallyModified: !!snap.externallyModified,
    compaction: session.isCompacting ? { reason: 'unknown' } : null,
    host: snap.host && snap.host.kind ? snap.host : { kind: 'worker' },
    asks: Array.isArray(snap.asks) ? snap.asks.filter(isAsk) : [],
    hostPrompt: snap.hostPrompt || null,
    takeover: snap.takeover || null,
    tools: toolsFromSnapshot(snap.runningTools),
    dialogDeadlines: deadlinesFromSnapshot(snap.dialogDeadlines),
  };
}

// runningTools: { toolCallId: { toolName, args, partialResult|null } } -> 与 tool_execution_* 事件相同的形状
function toolsFromSnapshot(running) {
  const tools = {};
  if (!running || typeof running !== 'object') return tools;
  for (const [id, t] of Object.entries(running)) {
    if (!t || typeof t !== 'object') continue;
    tools[id] = { phase: 'running', toolName: t.toolName, args: t.args, partialResult: t.partialResult ?? undefined };
  }
  return tools;
}

// dialogDeadlines: { dialogId: ISO } -> { dialogId: 毫秒 }，忽略无法解析的值
function deadlinesFromSnapshot(map) {
  const out = {};
  if (!map || typeof map !== 'object') return out;
  for (const [id, iso] of Object.entries(map)) {
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) out[id] = ms;
  }
  return out;
}

function cloneMessage(m) {
  return { ...m, content: Array.isArray(m.content) ? m.content.map((b) => ({ ...b })) : m.content };
}

function pendingAssistant() {
  return { role: 'assistant', content: [], stopReason: 'pending', timestamp: Date.now() };
}

function appendMessage(messages, msg) {
  const last = messages[messages.length - 1];
  // 防御：同一条消息重复到达（同角色同时间戳）时替换而不是追加
  if (last && last.role === msg.role && last.timestamp != null && last.timestamp === msg.timestamp) {
    return [...messages.slice(0, -1), msg];
  }
  return [...messages, msg];
}

// 把一条 assistantMessageEvent 应用到正在生成的消息上
export function applyAssistantEvent(message, ev) {
  const msg = cloneMessage(message || pendingAssistant());
  const content = Array.isArray(msg.content) ? msg.content : [];
  msg.content = content;
  const i = ev.contentIndex;
  const ensure = (init) => {
    while (content.length <= i) content.push(null);
    if (!content[i]) content[i] = init;
    return content[i];
  };
  switch (ev.type) {
    case 'text_start':
      ensure();
      content[i] = { type: 'text', text: '' };
      break;
    case 'text_delta': {
      const b = ensure({ type: 'text', text: '' });
      content[i] = { ...b, text: (b.text || '') + (ev.delta || '') };
      break;
    }
    case 'text_end':
      ensure();
      content[i] = { type: 'text', text: typeof ev.content === 'string' ? ev.content : content[i]?.text || '' };
      break;
    case 'thinking_start':
      ensure();
      content[i] = { type: 'thinking', thinking: '' };
      break;
    case 'thinking_delta': {
      const b = ensure({ type: 'thinking', thinking: '' });
      content[i] = { ...b, thinking: (b.thinking || '') + (ev.delta || '') };
      break;
    }
    case 'thinking_end':
      ensure();
      content[i] = {
        type: 'thinking',
        thinking: typeof ev.content === 'string' ? ev.content : content[i]?.thinking || '',
      };
      break;
    case 'toolcall_start':
      ensure();
      content[i] = { type: 'toolCall', id: ev.id, name: ev.toolName, arguments: {}, partialArgs: '' };
      break;
    case 'toolcall_delta': {
      const b = ensure({ type: 'toolCall', id: undefined, name: '', arguments: {}, partialArgs: '' });
      content[i] = { ...b, partialArgs: (b.partialArgs || '') + (ev.delta || '') };
      break;
    }
    case 'toolcall_end':
      ensure();
      if (ev.toolCall) content[i] = ev.toolCall;
      break;
    case 'done':
      if (ev.message) return cloneMessage(ev.message);
      break;
    case 'error':
      if (ev.error && typeof ev.error === 'object') return cloneMessage(ev.error);
      break;
    default:
      break;
  }
  return msg;
}

// 应用一条 rpc 事件（Pi stdout 记录原样）
export function applyRpc(state, ev) {
  if (!ev || typeof ev !== 'object') return state;
  switch (ev.type) {
    case 'agent_start':
      return { ...state, isRunning: true };
    case 'agent_settled':
      return { ...state, isRunning: false, streaming: null, retry: null, compaction: null };
    case 'message_start': {
      const m = ev.message;
      if (m && m.role === 'assistant') return { ...state, streaming: cloneMessage(m) };
      return state;
    }
    case 'message_update':
      if (!ev.assistantMessageEvent) return state;
      return { ...state, streaming: applyAssistantEvent(state.streaming, ev.assistantMessageEvent) };
    case 'message_end': {
      const m = ev.message;
      if (!m) return state;
      const next = { ...state, messages: appendMessage(state.messages, m) };
      if (m.role === 'assistant') next.streaming = null;
      return next;
    }
    case 'tool_execution_start':
      return setTool(state, ev.toolCallId, { phase: 'running', toolName: ev.toolName, args: ev.args });
    case 'tool_execution_update':
      return setTool(state, ev.toolCallId, {
        phase: 'running',
        toolName: ev.toolName,
        args: ev.args,
        partialResult: ev.partialResult,
      });
    case 'tool_execution_end':
      // 结束后只用最终结果；丢掉进行中的部分结果，不再显示其中的临时图片，也不占内存
      return setTool(state, ev.toolCallId, {
        phase: 'done',
        partialResult: undefined,
        toolName: ev.toolName,
        result: ev.result,
        isError: !!ev.isError,
        durationMs: ev.durationMs,
      });
    case 'queue_update':
      return { ...state, queue: { steering: ev.steering || [], followUp: ev.followUp || [] } };
    case 'session_info_changed': {
      const session = { ...state.session };
      if (ev.name) session.sessionName = ev.name;
      else delete session.sessionName;
      return { ...state, session };
    }
    case 'thinking_level_changed':
      return { ...state, session: { ...state.session, thinkingLevel: ev.level } };
    case 'model_changed':
      return ev.model ? { ...state, session: { ...state.session, model: ev.model } } : state;
    case 'ask_prompt': {
      const ask = { toolCallId: ev.toolCallId, questions: ev.questions };
      if (!isAsk(ask)) return state;
      return { ...state, asks: [...state.asks.filter((a) => a.toolCallId !== ask.toolCallId), ask] };
    }
    case 'ask_closed':
      return removeAsk(state, ev.toolCallId);
    case 'host_prompt':
      return { ...state, hostPrompt: ev.active ? { kind: ev.kind, title: ev.title || '' } : null };
    case 'compaction_start':
      return { ...state, compaction: { reason: ev.reason } };
    case 'compaction_end':
      return { ...state, compaction: null };
    case 'auto_retry_start':
      return {
        ...state,
        retry: {
          attempt: ev.attempt,
          maxAttempts: ev.maxAttempts,
          delayMs: ev.delayMs,
          errorMessage: ev.errorMessage,
          startedAt: Date.now(),
        },
      };
    case 'auto_retry_end':
      return { ...state, retry: null };
    case 'extension_ui_request':
      return applyUiRequest(state, ev);
    default:
      return state;
  }
}

function setTool(state, id, patch) {
  if (!id) return state;
  const prev = state.tools[id] || {};
  return { ...state, tools: { ...state.tools, [id]: { ...prev, ...patch } } };
}

function applyUiRequest(state, req) {
  if (isDialogRequest(req)) {
    if (state.dialogs.some((d) => d.id === req.id)) return state;
    return { ...state, dialogs: [...state.dialogs, req] };
  }
  switch (req.method) {
    case 'setStatus': {
      const statuses = { ...state.statuses };
      if (req.statusText == null || req.statusText === '') delete statuses[req.statusKey];
      else statuses[req.statusKey] = req.statusText;
      return { ...state, statuses };
    }
    case 'setWidget': {
      const widgets = { ...state.widgets };
      if (!Array.isArray(req.widgetLines)) delete widgets[req.widgetKey];
      else widgets[req.widgetKey] = req;
      return { ...state, widgets };
    }
    default:
      // notify / setTitle / set_editor_text 不改变持久状态，由界面层做一次性处理
      return state;
  }
}

// 应用一条 worker 事件
export function applyWorker(state, ev) {
  if (!ev) return state;
  if (ev.type === 'detached') return { ...state, detached: { reason: ev.reason }, isRunning: false, streaming: null, dialogs: [] };
  if (ev.type === 'takeover') return { ...state, takeover: ev.takeover || null };
  if (ev.type === 'exited') {
    if (state.detached) return state; // 已在切换宿主，不显示“进程已退出”
    const { type, ...rest } = ev;
    return { ...state, exited: rest, isRunning: false, streaming: null, dialogs: [] };
  }
  if (ev.type === 'externally_modified') return { ...state, externallyModified: true };
  // 某个对话框已在别处作答或已超时
  if (ev.type === 'dialog_resolved' && ev.id) return removeDialog(state, ev.id);
  return state;
}

export function removeAsk(state, toolCallId) {
  return { ...state, asks: state.asks.filter((a) => a.toolCallId !== toolCallId) };
}

export function removeDialog(state, id) {
  const dialogDeadlines = { ...state.dialogDeadlines };
  delete dialogDeadlines[id];
  return { ...state, dialogs: state.dialogs.filter((d) => d.id !== id), dialogDeadlines };
}

// 消息里 toolResult 的索引：toolCallId -> ToolResultMessage
export function indexToolResults(messages) {
  const map = new Map();
  for (const m of messages) if (m && m.role === 'toolResult' && m.toolCallId) map.set(m.toolCallId, m);
  return map;
}

// 所有 assistant 消息里出现过的 toolCall id
export function collectToolCallIds(messages, streaming) {
  const ids = new Set();
  const scan = (m) => {
    if (m && m.role === 'assistant' && Array.isArray(m.content))
      for (const b of m.content) if (b && b.type === 'toolCall' && b.id) ids.add(b.id);
  };
  messages.forEach(scan);
  scan(streaming);
  return ids;
}

// 消息的纯文本（用于用户消息、复制等）
export function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}
