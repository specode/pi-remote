// 对话屏的辅助面板：模型/思考强度、菜单、重命名、统计。
import { html, useEffect, useState } from '../html.js';
import { api, rpc } from '../api.js';
import { isCurrent, visibleModels } from './model-list.js';
import { Sheet, Loading, ErrorBox, toast } from '../ui.js';
import { cx, formatTokens, prettyPath } from '../util.js';

const LEVEL_LABEL = { off: '关', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最大' };

export function modelLabel(model) {
  if (!model) return '未选模型';
  return model.name || model.id;
}

export function ModelSheet({ workerId, session, initialQuery, onClose, onChanged }) {
  const [models, setModels] = useState(null);
  const [levels, setLevels] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState('scoped');
  const [query, setQuery] = useState(initialQuery || '');
  const cur = session.model;

  const loadLevels = () =>
    rpc(workerId, { type: 'get_available_thinking_levels' }).then(
      (d) => setLevels(d?.levels || []),
      () => setLevels([]),
    );
  useEffect(() => {
    api.models(workerId).then(d => setModels(d.models), setError);
    loadLevels();
  }, [workerId]);

  const pickModel = async (m) => {
    if (busy) return;
    setBusy(true);
    try {
      await rpc(workerId, { type: 'set_model', provider: m.provider, modelId: m.id });
      const st = await rpc(workerId, { type: 'get_state' });
      onChanged(st);
      loadLevels();
      toast('已切换到 ' + modelLabel(m));
    } catch (e) {
      toast('切换模型失败：' + e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const pickLevel = async (level) => {
    if (busy) return;
    setBusy(true);
    try {
      await rpc(workerId, { type: 'set_thinking_level', level });
      onChanged({ ...session, thinkingLevel: level });
    } catch (e) {
      toast('设置思考强度失败：' + e.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const hasScope = models?.some(m => m.scopeIndex != null);
  const list = visibleModels(models || [], hasScope && view === 'scoped', query, cur);

  return html`<${Sheet} title="模型" class="model-sheet" onClose=${onClose}>
    ${levels && levels.length > 1
      ? html`<div class="section-label">思考强度</div>
          <div class="chips">
            ${levels.map(
              (l) => html`<button
                key=${l}
                class=${cx('chip', session.thinkingLevel === l && 'on')}
                disabled=${busy}
                onClick=${() => pickLevel(l)}
              >
                ${LEVEL_LABEL[l] || l}
              </button>`,
            )}
          </div>`
      : null}
    ${error ? html`<${ErrorBox} error=${error} />` : null}
    ${!models && !error ? html`<${Loading} />` : null}
    ${models && html`<div class="model-controls">
      ${hasScope ? html`<div class="chips" role="group" aria-label="模型范围">
        ${[['scoped', '自选模型'], ['all', '全部模型']].map(([key, label]) =>
          html`<button class=${cx('chip', view === key && 'on')} aria-pressed=${view === key}
            onClick=${() => setView(key)}>${label}</button>`)}
      </div>` : html`<strong>全部模型</strong>`}
      <input class="input" type="search" aria-label="搜索模型" placeholder="搜索名称、ID 或提供商"
        value=${query} onInput=${e => setQuery(e.currentTarget.value)} />
    </div>`}
    ${models && !list.length && html`<div class="placeholder">${models.length ? '没有匹配的模型' : '没有可用模型'}</div>`}
    ${list.map(m => {
      const on = isCurrent(m, cur);
      return html`<button key=${JSON.stringify([m.provider, m.id])} class=${cx('option', on && 'on')}
        aria-current=${on ? 'true' : undefined} disabled=${busy} onClick=${() => pickModel(m)}>
        <span class="model-title"><strong>${modelLabel(m)}</strong>${on && html`<span class="model-current">✓ 当前</span>`}</span>
        <span class="muted small">${m.provider}/${m.id}${m.isDefault ? ' · 默认' : ''}${m.input?.includes('image') ? ' · 图片' : ''}${m.reasoning ? ' · 推理' : ''}</span>
      </button>`;
    })}
  <//>`;
}

export function MenuSheet({ state, onClose, onRename, onCompact, onStats, onCopy, onNew, onReload, onReconnect }) {
  const item = (label, fn, disabled, hint) =>
    html`<button class="option" disabled=${disabled} onClick=${() => (onClose(), fn())}>
      <span>${label}</span>${hint ? html`<span class="muted small">${hint}</span>` : null}
    </button>`;
  const host = state.host?.kind === 'terminal' ? `电脑终端（pid ${state.host.pid}）` : 'pi-remote 后台进程';
  return html`<${Sheet} title="会话" onClose=${onClose}>
    <div class="options">
      ${item('复制最后一条回复', onCopy, !state.ready, '/copy')}
      ${item('重命名', onRename, !state.ready, '/name')}
      ${item('压缩上下文', onCompact, !state.ready || state.isRunning || !!state.compaction, '/compact')}
      ${item('用量统计', onStats, !state.ready, '/session')}
      ${item('新建会话', onNew, false, '/new')}
      ${item('重新加载 Pi', onReload, !state.ready || state.isRunning, '/reload · 扩展、技能、提示模板改动后使用')}
      ${item('重新连接', onReconnect)}
    </div>
    <div class="kv">
      <div><span class="muted">运行在</span><span>${host}</span></div>
      <div><span class="muted">目录</span><span>${prettyPath(state.cwd)}</span></div>
      <div><span class="muted">会话文件</span><span>${state.sessionFile ? prettyPath(state.sessionFile) : '尚未写入'}</span></div>
      <div><span class="muted">Worker</span><span>${state.workerId}</span></div>
    </div>
  <//>`;
}

export function RenameSheet({ workerId, current, onClose }) {
  const [name, setName] = useState(current || '');
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await rpc(workerId, { type: 'set_session_name', name: name.trim() });
      onClose();
    } catch (err) {
      toast('重命名失败：' + err.message, 'error');
      setBusy(false);
    }
  };
  return html`<${Sheet} title="重命名会话" onClose=${onClose}>
    <form class="dialog-form" onSubmit=${submit}>
      <input class="input" value=${name} onInput=${(e) => setName(e.target.value)} placeholder="会话名称" />
      <div class="btn-row">
        <button type="button" class="btn ghost" onClick=${onClose}>取消</button>
        <button type="submit" class="btn primary" disabled=${busy || !name.trim()}>保存</button>
      </div>
    </form>
  <//>`;
}

export function StatsSheet({ workerId, onClose }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    rpc(workerId, { type: 'get_session_stats' }).then(setData, setError);
  }, [workerId]);
  const ctx = data?.contextUsage;
  return html`<${Sheet} title="用量统计" onClose=${onClose}>
    ${error ? html`<${ErrorBox} error=${error} />` : null}
    ${!data && !error ? html`<${Loading} />` : null}
    ${data
      ? html`<div class="kv">
          ${ctx
            ? html`<div>
                <span class="muted">上下文</span>
                <span>${ctx.tokens == null ? '—' : formatTokens(ctx.tokens)} / ${formatTokens(ctx.contextWindow)}${ctx.percent != null ? ` (${Math.round(ctx.percent)}%)` : ''}</span>
              </div>`
            : null}
          <div>
            <span class="muted">消息</span>
            <span>用户 ${data.userMessages ?? '—'} · 助手 ${data.assistantMessages ?? '—'} · 工具 ${data.toolCalls ?? '—'}</span>
          </div>
          <div><span class="muted">输入</span><span>${formatTokens(data.tokens?.input)}</span></div>
          <div><span class="muted">输出</span><span>${formatTokens(data.tokens?.output)}</span></div>
          <div><span class="muted">缓存读/写</span><span>${formatTokens(data.tokens?.cacheRead)} / ${formatTokens(data.tokens?.cacheWrite)}</span></div>
          <div><span class="muted">费用</span><span>${typeof data.cost === 'number' ? '$' + data.cost.toFixed(4) : '—'}</span></div>
        </div>`
      : null}
  <//>`;
}
