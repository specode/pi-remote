// 第二屏：某目录的会话列表 + 新建会话。
import { html, useEffect } from '../html.js';
import { api } from '../api.js';
import { Icon } from '../icons.js';
import { routeHref } from '../router.js';
import { TopBar, Loading, ErrorBox, useLoad } from '../ui.js';
import { cx, relTime, prettyPath, baseName } from '../util.js';

export function SessionsScreen({ cwd, activePath, activeWorker, embedded }) {
  const { data, error, loading, reload } = useLoad(() => api.sessions(cwd), [cwd]);

  // 页面可见时每 15 秒刷新一次（运行中标记、外部修改标记会变）
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === 'visible' && reload(), 15000);
    return () => clearInterval(t);
  }, [cwd]);

  const sessions = data?.sessions || [];
  return html`<section class="screen">
    <${TopBar} back=${embedded ? null : routeHref('/')} title=${baseName(cwd)} subtitle=${prettyPath(cwd)}>
      <button class="icon-btn" onClick=${reload} aria-label="刷新"><${Icon} name="refresh" /></button>
    <//>
    <div class="scroll">
      <a class="row row-action primary" href=${routeHref('/chat', { cwd, new: '1' })}>
        <span class="row-icon"><${Icon} name="plus" /></span>
        <span class="row-text"><span class="row-title">新建会话</span></span>
      </a>
      ${loading && !data ? html`<${Loading} />` : null}
      ${error ? html`<${ErrorBox} error=${error} onRetry=${reload} />` : null}
      ${data && !sessions.length ? html`<div class="placeholder">这个目录还没有会话</div>` : null}
      ${sessions.map(
        (s) => html`<a
          key=${s.path}
          class=${cx(
            'row',
            (s.path === activePath || (activeWorker && s.workerId === activeWorker)) && 'row-active',
          )}
          href=${routeHref('/chat', { path: s.path, cwd, ...(s.workerId ? { w: s.workerId } : {}) })}
        >
          <span class="row-text">
            <span class="row-title">${s.name || s.firstMessage || '（空会话）'}</span>
            <span class="row-sub">
              ${relTime(s.modified)}
              ${s.host === 'terminal' ? html`<span class="badge badge-term">电脑终端</span>` : null}
              ${s.running ? html`<span class="badge badge-run">运行中</span>` : null}
              ${!s.running && s.host === 'worker' ? html`<span class="badge">已打开</span>` : null}
              ${s.externallyModified ? html`<span class="badge badge-warn">可能在别处运行</span>` : null}
            </span>
          </span>
          <${Icon} name="chevron" class="row-chevron" />
        </a>`,
      )}
    </div>
  </section>`;
}
