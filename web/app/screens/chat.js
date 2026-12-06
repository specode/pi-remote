// 第三屏：对话。
// 数据流：SSE snapshot -> 整体重建；rpc / worker 事件 -> store.js 的纯函数增量推进。
// 事件先进队列，每帧合并处理一次，避免流式输出时每个 delta 都触发一次渲染。
import { html, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from '../html.js';
import { api, rpc } from '../api.js';
import { navigate, routeHref } from '../router.js';
import { Icon } from '../icons.js';
import { Loading, ErrorBox, toast } from '../ui.js';
import { prettyPath, copyText } from '../util.js';
import {
  emptyChatState,
  fromSnapshot,
  applyRpc,
  applyWorker,
  removeDialog,
  removeAsk,
  messageText,
} from '../chat/store.js';
import { classifyInput, matchModel, THINKING_LEVELS } from '../chat/commands.js';
import { AskSheet } from '../chat/ask.js';
import { WorkerStream } from '../chat/stream.js';
import { MessageList } from '../chat/messages.js';
import { Composer } from '../chat/composer.js';
import { ExtensionDialog } from '../chat/dialogs.js';
import { ModelSheet, MenuSheet, RenameSheet, StatsSheet, modelLabel } from '../chat/sheets.js';

// ---------- 路由入口：先拿到 workerId ----------
export function ChatRoute({ params }) {
  const { w, path, cwd } = params;
  const isNew = params.new === '1';
  const [error, setError] = useState(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (w) return;
    let alive = true;
    setError(null);
    const p = path ? api.openSession(path) : cwd && isNew ? api.newSession(cwd) : Promise.reject(new Error('缺少会话参数'));
    p.then(
      (res) => alive && navigate('/chat', { path, cwd, w: res.workerId }, { replace: true }),
      (e) => alive && setError(e),
    );
    return () => {
      alive = false;
    };
  }, [w, path, cwd, isNew, tick]);

  if (w) return html`<${ChatScreen} key=${w} workerId=${w} path=${path} cwd=${cwd} />`;
  return html`<section class="screen">
    <header class="bar">
      <a class="icon-btn" href=${cwd ? routeHref('/dir', { cwd }) : routeHref('/')} aria-label="返回"><${Icon} name="back" /></a>
      <div class="bar-title"><div class="bar-main">${isNew ? '新建会话' : '打开会话'}</div></div>
      <div class="bar-actions"></div>
    </header>
    <div class="scroll">
      ${error ? html`<${ErrorBox} error=${error} onRetry=${() => setTick(tick + 1)} />` : html`<${Loading} text="正在启动 Pi…" />`}
    </div>
  </section>`;
}

// ---------- 对话屏 ----------
function ChatScreen({ workerId, path, cwd }) {
  const [state, setState] = useState(emptyChatState);
  const [conn, setConn] = useState('connecting');
  const [inject, setInject] = useState(null);
  const [sheet, setSheet] = useState(null); // 'model' | 'menu' | 'rename' | 'stats'
  const [modelQuery, setModelQuery] = useState('');
  const [hiddenAsks, setHiddenAsks] = useState(() => new Set());
  const [reopening, setReopening] = useState(false);
  const [reopenFailed, setReopenFailed] = useState(false);
  const streamRef = useRef(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  // ---- 事件队列（每帧处理一次） ----
  const queue = useRef([]);
  const scheduled = useRef(false);
  const flush = useCallback(() => {
    scheduled.current = false;
    let items = queue.current;
    queue.current = [];
    // 队列里有快照时，之前的事件都已被快照覆盖
    const lastSnap = items.map((x) => x.kind).lastIndexOf('snapshot');
    if (lastSnap > 0) items = items.slice(lastSnap);
    setState((s0) => {
      let s = s0;
      for (const it of items) {
        if (it.kind === 'snapshot') s = fromSnapshot(it.data);
        else if (it.kind === 'rpc') s = applyRpc(s, it.data);
        else if (it.kind === 'worker') s = applyWorker(s, it.data);
        else if (it.kind === 'fn') s = it.fn(s);
      }
      return s;
    });
    for (const it of items) if (it.kind === 'rpc') sideEffect(it.data);
  }, []);
  const enqueue = useCallback((item) => {
    queue.current.push(item);
    if (!scheduled.current) {
      scheduled.current = true;
      // 后台标签页里 rAF 不触发，用 setTimeout 兜底，保证状态及时推进
      if (document.visibilityState === 'visible') requestAnimationFrame(flush);
      else setTimeout(flush, 100);
    }
  }, []);
  const update = (fn) => enqueue({ kind: 'fn', fn });

  // 一次性副作用：提示条、填输入框、压缩后刷新消息
  const sideEffect = (ev) => {
    if (ev.type === 'extension_ui_request') {
      if (ev.method === 'notify') toast(ev.message, ev.notifyType || 'info');
      else if (ev.method === 'set_editor_text') setInject({ text: ev.text ?? '', seq: Date.now() + Math.random() });
    } else if (ev.type === 'extension_error') {
      toast(`扩展出错：${ev.error}`, 'error');
    } else if (ev.type === 'compaction_end') {
      if (ev.result) {
        toast('上下文已压缩');
        rpc(workerId, { type: 'get_messages' }).then(
          (d) => d?.messages && update((s) => ({ ...s, messages: d.messages })),
          () => {},
        );
      } else if (ev.errorMessage) toast('压缩失败：' + ev.errorMessage, 'error');
    } else if (ev.type === 'agent_settled' && !stateRef.current.sessionFile) {
      // 新会话的文件路径可能在首次运行后才确定；补读一次 get_state，便于刷新后重新打开
      rpc(workerId, { type: 'get_state' }).then(
        (st) =>
          st &&
          update((s) => ({
            ...s,
            session: { ...s.session, ...st },
            sessionFile: st.sessionFile ?? s.sessionFile,
            sessionId: st.sessionId ?? s.sessionId,
          })),
        () => {},
      );
    } else if (ev.type === 'auto_retry_end' && ev.success === false) {
      toast('重试失败：' + (ev.finalError || ''), 'error');
    }
  };

  // ---- SSE ----
  useEffect(() => {
    const st = new WorkerStream(api.eventsUrl(workerId), {
      onSnapshot: (d) => enqueue({ kind: 'snapshot', data: d }),
      onRpc: (d) => enqueue({ kind: 'rpc', data: d }),
      onWorker: (d) => enqueue({ kind: 'worker', data: d }),
      onStatus: setConn,
      onGone: () => {
        // worker 被回收（空闲超时）或服务重启：有会话文件就自动重新打开一次
        if (path) reopen();
      },
    });
    streamRef.current = st;
    st.start();
    return () => st.close();
  }, [workerId]);

  // 快照里拿到会话文件后写进地址，以便刷新/收藏后还能重新打开（workerId 不变，不会重建本组件）
  useEffect(() => {
    if (state.sessionFile && state.sessionFile !== path)
      navigate('/chat', { path: state.sessionFile, cwd: state.cwd || cwd, w: workerId }, { replace: true });
  }, [state.sessionFile]);

  // 宿主离开（交给电脑终端、终端退出、重新加载）：自动重新打开，服务端会给出新的宿主
  useEffect(() => {
    if (state.detached) reopen({ detached: true });
  }, [state.detached]);

  const reopen = async (opts) => {
    const file = stateRef.current.sessionFile || path;
    if (!file) return;
    setReopening(true);
    setReopenFailed(false);
    try {
      // 服务端对“已被外部修改”的 worker 会先关闭再新开一个 Pi 从磁盘加载，所以重新加载也是普通 open
      const res = await api.openSession(file);
      if (res.workerId === workerId) {
        if (opts?.reload) toast('服务端仍返回原进程，未能重新加载', 'warning');
        streamRef.current?.restart();
      } else {
        navigate('/chat', { path: file, cwd: stateRef.current.cwd || cwd, w: res.workerId }, { replace: true });
      }
    } catch (e) {
      setReopenFailed(true);
      toast('重新打开失败：' + e.message, 'error');
    } finally {
      setReopening(false);
    }
  };

  // ---- 标题 ----
  const title = useMemo(() => {
    if (state.session.sessionName) return state.session.sessionName;
    const first = state.messages.find((m) => m && m.role === 'user');
    const t = first ? messageText(first.content).trim().split('\n')[0] : '';
    return t || (state.ready ? '新会话' : '…');
  }, [state.session.sessionName, state.messages]);
  useEffect(() => {
    document.title = title + ' · pi-remote';
    return () => (document.title = 'pi-remote');
  }, [title]);

  // ---- 滚动：贴底时跟随新内容 ----
  const scrollRef = useRef();
  const stick = useRef(true);
  const [showDown, setShowDown] = useState(false);
  const onScroll = () => {
    const el = scrollRef.current;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    stick.current = near;
    if (showDown === near) setShowDown(!near);
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  });
  // 底部区域变高（附件、输入框长高、键盘弹出）时滚动区变矮；贴底状态下保持贴底
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // 图片加载完成可能改变高度（例如单张图的宽度变化导致换行）；贴底时继续贴底
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onLoad = (e) => {
      if (e.target.tagName === 'IMG' && stick.current) el.scrollTop = el.scrollHeight;
    };
    el.addEventListener('load', onLoad, true);
    return () => el.removeEventListener('load', onLoad, true);
  }, []);
  const toBottom = () => {
    const el = scrollRef.current;
    stick.current = true;
    setShowDown(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  // ---- 操作 ----
  const send = async ({ text, images, mode }) => {
    const c = classifyInput(text, images);
    if (c?.kind === 'terminal') {
      toast(`/${c.name} 只能在电脑终端里使用`, 'warning');
      return true; // 保留输入
    }
    if (c?.kind === 'builtin') return builtin(c);
    const cmd = { type: 'prompt', message: text };
    if (images.length) cmd.images = images;
    if (mode) cmd.streamingBehavior = mode;
    stick.current = true;
    await rpc(workerId, cmd);
  };
  const abort = () => rpc(workerId, { type: 'abort' }).catch((e) => toast('中断失败：' + e.message, 'error'));
  const clearQueue = async () => {
    try {
      const d = await rpc(workerId, { type: 'clear_queue' });
      const restored = [...(d?.steering || []), ...(d?.followUp || [])].join('\n\n');
      if (restored) setInject({ text: restored, seq: Date.now() });
    } catch (e) {
      toast('清空队列失败：' + e.message, 'error');
    }
  };
  const respond = async (body) => {
    try {
      await api.uiResponse(workerId, body);
    } catch (e) {
      toast('回复失败：' + e.message, 'error');
    }
    // 无论成功与否都收起：失败通常意味着该对话框已在别处作答或已超时
    update((s) => removeDialog(s, body.id));
  };
  const compact = (customInstructions) =>
    rpc(workerId, { type: 'compact', ...(customInstructions ? { customInstructions } : {}) }).catch((e) =>
      toast('压缩失败：' + e.message, 'error'),
    );
  const copyLast = async () => {
    try {
      const d = await rpc(workerId, { type: 'get_last_assistant_text' });
      if (!d?.text) return toast('还没有可复制的回复', 'warning');
      await copyText(d.text);
      toast('已复制最后一条回复');
    } catch (e) {
      toast('复制失败：' + e.message, 'error');
    }
  };
  const reloadHost = async () => {
    try {
      await api.reload(workerId);
      toast('正在重新加载 Pi…');
    } catch (e) {
      toast('重新加载失败：' + e.message, 'error');
    }
  };
  const newSession = () => navigate('/chat', { cwd: dir, new: '1' });
  const submitAsk = async (body) => {
    try {
      await api.ask(workerId, body);
      update((x) => removeAsk(x, body.toolCallId));
      toast(body.cancel ? '已拒绝回答' : '已提交回答');
    } catch (e) {
      toast('提交失败：' + e.message, 'error');
    }
  };
  // 网页实现的内置命令（/model、/compact 等），见 chat/commands.js
  const builtin = async ({ name, args }) => {
    const s0 = stateRef.current;
    switch (name) {
      case 'model': {
        if (args) {
          const { models } = await api.models(workerId);
          const m = matchModel(models, args);
          if (m) {
            await rpc(workerId, { type: 'set_model', provider: m.provider, modelId: m.id });
            const st = await rpc(workerId, { type: 'get_state' });
            update((x) => ({ ...x, session: { ...x.session, ...st } }));
            toast('已切换到 ' + modelLabel(m));
            return;
          }
        }
        setModelQuery(args);
        setSheet('model');
        return;
      }
      case 'thinking': {
        const level = args.toLowerCase();
        if (!level) return setSheet('model');
        if (!THINKING_LEVELS.includes(level)) throw new Error('未知的思考强度：' + args);
        await rpc(workerId, { type: 'set_thinking_level', level });
        update((x) => ({ ...x, session: { ...x.session, thinkingLevel: level } }));
        toast('思考强度：' + level);
        return;
      }
      case 'name':
        if (!args) return setSheet('rename');
        await rpc(workerId, { type: 'set_session_name', name: args });
        return;
      case 'compact':
        if (s0.isRunning) throw new Error('运行中不能压缩');
        compact(args);
        toast('正在压缩上下文…');
        return;
      case 'session':
        return setSheet('stats');
      case 'copy':
        return copyLast();
      case 'new':
        return newSession();
      case 'resume':
        return navigate('/dir', { cwd: dir });
      case 'reload':
        return reloadHost();
    }
  };
  const getCommands = () =>
    rpc(workerId, { type: 'get_commands' }).then((d) =>
      (d?.commands || [])
        .map((c) => (typeof c === 'string' ? { name: c } : c))
        .filter((c) => c && typeof c.name === 'string'),
    );

  // ---- 派生 ----
  const s = state;
  const dir = s.cwd || cwd;
  const locked = !!s.exited || s.externallyModified || conn === 'gone' || !!s.detached;
  const onTerminal = s.host?.kind === 'terminal';
  const ask = !s.detached && s.asks.find((a) => !hiddenAsks.has(a.toolCallId));
  const hiddenAskCount = s.asks.filter((a) => hiddenAsks.has(a.toolCallId)).length;
  const statusParts = [];
  if (s.retry) statusParts.push(`第 ${s.retry.attempt}/${s.retry.maxAttempts} 次重试：${s.retry.errorMessage || ''}`);
  if (s.compaction) statusParts.push('正在压缩上下文…');
  for (const [k, v] of Object.entries(s.statuses)) statusParts.push(v);
  const widgetsAbove = Object.entries(s.widgets).filter(([, w]) => w.widgetPlacement !== 'belowEditor');
  const widgetsBelow = Object.entries(s.widgets).filter(([, w]) => w.widgetPlacement === 'belowEditor');
  const queued = [...s.queue.steering.map((t) => ['插入', t]), ...s.queue.followUp.map((t) => ['排队', t])];
  const dialog = !s.exited && s.dialogs[0];
  const level = s.session.thinkingLevel;

  return html`<section class="screen chat">
    <header class="bar">
      <a class="icon-btn" href=${dir ? routeHref('/dir', { cwd: dir }) : routeHref('/')} aria-label="返回"><${Icon} name="back" /></a>
      <div class="bar-title">
        <div class="bar-main" title=${title}>${title}</div>
        <button class="bar-sub model-btn" onClick=${() => setSheet('model')} disabled=${!s.ready || locked}>
          ${s.ready ? html`${modelLabel(s.session.model)}${level && level !== 'off' ? ' · ' + level : ''} ▾` : ' '}
        </button>
      </div>
      <div class="bar-actions">
        ${onTerminal
          ? html`<button
              class="host-chip"
              onClick=${() => toast(`这个会话正由电脑终端里的 pi 运行（pid ${s.host.pid}），两边的输入会实时同步。`)}
              aria-label="会话运行在电脑终端"
            >
              <${Icon} name="monitor" size=${14} /><span>终端</span>
            </button>`
          : null}
        <span class=${'conn conn-' + conn} title=${connText(conn)} role="status" aria-label=${connText(conn)}>
          <span class="conn-dot"></span><span class="conn-text">${conn === 'live' ? '' : connText(conn)}</span>
        </span>
        <button class="icon-btn" onClick=${() => setSheet('menu')} aria-label="更多"><${Icon} name="more" /></button>
      </div>
    </header>

    <div class="chat-body">
    <div class="scroll chat-scroll" ref=${scrollRef} onScroll=${onScroll}>
      ${!s.ready && conn !== 'gone'
        ? html`<${Loading} text=${conn === 'reconnecting' ? '正在重新连接…' : '正在连接…'} />`
        : null}
      ${s.ready && !s.messages.length && !s.streaming
        ? html`<div class="placeholder empty-chat">
            <div class="muted">${prettyPath(dir)}</div>
            <div>发送第一条消息开始</div>
          </div>`
        : null}
      <${MessageList}
        messages=${s.messages}
        streaming=${s.streaming}
        tools=${s.tools}
        isRunning=${s.isRunning}
        cwd=${dir}
      />
    </div>
    ${showDown
      ? html`<button class="to-bottom" onClick=${toBottom} aria-label="滚动到最新"><${Icon} name="down" /></button>`
      : null}
    </div>

    <footer class="chat-foot">
      ${s.exited
        ? html`<div class="banner banner-error">
            <div>
              <strong>Pi 进程已退出</strong>（${s.exited.signal ? '信号 ' + s.exited.signal : '退出码 ' + s.exited.code}）
            </div>
            ${s.exited.stderrTail ? html`<pre class="code">${s.exited.stderrTail}</pre>` : null}
            ${s.sessionFile || path
              ? html`<button class="btn primary" disabled=${reopening} onClick=${() => reopen()}>重新打开会话</button>`
              : html`<a class="btn" href=${routeHref('/dir', { cwd: dir })}>返回会话列表</a>`}
          </div>`
        : null}
      ${!s.exited && s.externallyModified
        ? html`<div class="banner banner-warn">
            <div>此会话正被其他 Pi 进程修改。继续在这里发送会让会话分支错乱，已停用输入。</div>
            <button class="btn primary" disabled=${reopening} onClick=${() => reopen({ reload: true })}>重新加载</button>
          </div>`
        : null}
      ${s.detached
        ? html`<div class="banner banner-info">
            <div><span class="spinner small"></span> ${detachedText(s.detached.reason)}</div>
            ${reopenFailed && !reopening ? html`<button class="btn primary" onClick=${() => reopen()}>重试</button>` : null}
          </div>`
        : null}
      ${s.takeover && !s.detached
        ? html`<div class="banner banner-warn">
            <div>
              电脑终端（pid ${s.takeover.pid}）想接手这个会话，${s.dialogs.length ? '回答完对话框后' : '这一轮结束后'}自动交接，
              之后两边仍会同步显示。
            </div>
            ${s.isRunning ? html`<button class="btn" onClick=${abort}>中断并交给电脑</button>` : null}
          </div>`
        : null}
      ${onTerminal && s.hostPrompt && !s.asks.length && !s.detached
        ? html`<div class="banner banner-warn">
            <div>
              电脑上有对话框在等待作答${s.hostPrompt.title ? '：' + s.hostPrompt.title : ''}。这类对话框只能在电脑上操作。
            </div>
          </div>`
        : null}
      ${hiddenAskCount && !ask
        ? html`<div class="banner banner-info">
            <div>电脑终端在等你回答 ${hiddenAskCount} 组问题。</div>
            <button class="btn primary" onClick=${() => setHiddenAsks(new Set())}>回答</button>
          </div>`
        : null}
      ${conn === 'gone' && !s.exited && !s.detached
        ? html`<div class="banner banner-warn">
            <div>${reopening ? '正在重新打开会话…' : '会话进程已不存在（可能因空闲被回收）。'}</div>
            ${s.sessionFile || path
              ? html`<button class="btn primary" disabled=${reopening} onClick=${() => reopen()}>重新打开</button>`
              : html`<a class="btn" href=${routeHref('/dir', { cwd: dir })}>返回会话列表</a>`}
          </div>`
        : null}
      ${statusParts.length || s.isRunning
        ? html`<div class="status-line">
            ${s.isRunning ? html`<span class="status-run"><span class="spinner small"></span>运行中</span>` : null}
            ${statusParts.map((t, i) => html`<span key=${i} class="status-item">${t}</span>`)}
          </div>`
        : null}
      ${widgetsAbove.map(([k, w]) => html`<pre key=${k} class="widget">${w.widgetLines.join('\n')}</pre>`)}
      ${queued.length
        ? html`<div class="queue">
            ${queued.map(([kind, t], i) => html`<div key=${i} class="queue-item"><span class="badge">${kind}</span>${t}</div>`)}
            ${onTerminal ? null : html`<button class="link-btn" onClick=${clearQueue}>撤回到输入框</button>`}
          </div>`
        : null}
      <${Composer}
        draftKey=${path || workerId}
        disabled=${locked || !s.ready}
        disabledReason=${s.detached ? '正在切换…' : s.exited ? 'Pi 进程已退出' : s.externallyModified ? '会话被外部修改，输入已停用' : conn === 'gone' ? '会话进程已不存在' : '正在连接…'}
        isRunning=${s.isRunning}
        supportsImages=${s.session.model ? !!s.session.model.input?.includes('image') : undefined}
        inject=${inject}
        onSend=${send}
        onAbort=${abort}
        getCommands=${getCommands}
      />
      ${widgetsBelow.map(([k, w]) => html`<pre key=${k} class="widget">${w.widgetLines.join('\n')}</pre>`)}
    </footer>

    ${ask && !dialog && !sheet
      ? html`<${AskSheet}
          key=${ask.toolCallId}
          ask=${ask}
          more=${s.asks.length - 1}
          onSubmit=${submitAsk}
          onHide=${() => setHiddenAsks(new Set([...hiddenAsks, ask.toolCallId]))}
        />`
      : null}
    ${dialog
      ? html`<${ExtensionDialog}
          key=${dialog.id}
          req=${dialog}
          deadlines=${s.dialogDeadlines}
          more=${s.dialogs.length - 1}
          onRespond=${respond}
          onExpire=${() => update((x) => removeDialog(x, dialog.id))}
        />`
      : null}
    ${sheet === 'model'
      ? html`<${ModelSheet}
          workerId=${workerId}
          session=${s.session}
          initialQuery=${modelQuery}
          onClose=${() => (setSheet(null), setModelQuery(''))}
          onChanged=${(st) => update((x) => ({ ...x, session: { ...x.session, ...st } }))}
        />`
      : null}
    ${sheet === 'menu'
      ? html`<${MenuSheet}
          state=${s}
          onClose=${() => setSheet(null)}
          onRename=${() => setSheet('rename')}
          onCompact=${() => compact()}
          onStats=${() => setSheet('stats')}
          onCopy=${copyLast}
          onNew=${newSession}
          onReload=${reloadHost}
          onReconnect=${() => streamRef.current?.restart()}
        />`
      : null}
    ${sheet === 'rename'
      ? html`<${RenameSheet} workerId=${workerId} current=${s.session.sessionName} onClose=${() => setSheet(null)} />`
      : null}
    ${sheet === 'stats' ? html`<${StatsSheet} workerId=${workerId} onClose=${() => setSheet(null)} />` : null}
  </section>`;
}

function detachedText(reason) {
  return (
    {
      handover: '电脑终端接手了这个会话，正在重新连接…',
      terminal_closed: '电脑终端已退出，正在改由后台进程继续…',
      terminal_switched: '电脑终端切换到了别的会话，这里改由后台进程继续…',
      reload: '正在重新加载 Pi…',
    }[reason] || '正在重新连接会话…'
  );
}

function connText(c) {
  return { connecting: '连接中', live: '已连接', reconnecting: '重连中', gone: '已断开' }[c] || c;
}
