// 第一屏：目录列表（有会话的目录）+ 浏览新目录。
import { html } from '../html.js';
import { api } from '../api.js';
import { Icon } from '../icons.js';
import { routeHref } from '../router.js';
import { TopBar, Loading, ErrorBox, useLoad } from '../ui.js';
import { cx, relTime, prettyPath, baseName } from '../util.js';

export function DirsScreen({ activeCwd }) {
  const { data, error, loading, reload } = useLoad(() => api.dirs(), []);
  const dirs = data?.dirs || [];
  const normal = dirs.filter((d) => !d.temp);
  const temp = dirs.filter((d) => d.temp);

  return html`<section class="screen">
    <${TopBar} title="pi-remote" subtitle="选择目录">
      <button class="icon-btn" onClick=${reload} aria-label="刷新"><${Icon} name="refresh" /></button>
    <//>
    <div class="scroll">
      <a class="row row-action" href=${routeHref('/browse')}>
        <span class="row-icon"><${Icon} name="search" /></span>
        <span class="row-text"><span class="row-title">浏览目录…</span></span>
        <${Icon} name="chevron" class="row-chevron" />
      </a>
      ${loading && !data ? html`<${Loading} />` : null}
      ${error ? html`<${ErrorBox} error=${error} onRetry=${reload} />` : null}
      ${data && !dirs.length ? html`<div class="placeholder">还没有任何会话。用“浏览目录”选一个开始。</div>` : null}
      ${normal.length ? html`<div class="section-label">最近</div>` : null}
      ${normal.map((d) => html`<${DirRow} key=${d.cwd} dir=${d} active=${d.cwd === activeCwd} />`)}
      ${temp.length
        ? html`<details class="fold">
            <summary class="section-label">临时目录 (${temp.length})</summary>
            ${temp.map((d) => html`<${DirRow} key=${d.cwd} dir=${d} active=${d.cwd === activeCwd} />`)}
          </details>`
        : null}
    </div>
  </section>`;
}

function DirRow({ dir, active }) {
  return html`<a
    class=${cx('row', !dir.exists && 'row-missing', active && 'row-active')}
    href=${routeHref('/dir', { cwd: dir.cwd })}
  >
    <span class="row-icon"><${Icon} name="folder" /></span>
    <span class="row-text">
      <span class="row-title">${dir.name || baseName(dir.cwd)}</span>
      <span class="row-sub">${prettyPath(dir.cwd)}${dir.exists ? '' : ' · 已不存在'}</span>
    </span>
    <span class="row-meta">
      <span>${relTime(dir.lastActivity)}</span>
      <span class="muted">${dir.sessionCount} 个会话</span>
    </span>
  </a>`;
}

export function BrowseScreen({ path }) {
  const { data, error, loading, reload } = useLoad(() => api.browse(path), [path]);
  return html`<section class="screen">
    <${TopBar}
      back=${data?.parent != null ? routeHref('/browse', { path: data.parent }) : routeHref('/')}
      title=${data ? baseName(data.path) : '浏览目录'}
      subtitle=${data ? prettyPath(data.path) : ''}
    />
    <div class="scroll">
      ${loading && !data ? html`<${Loading} />` : null}
      ${error ? html`<${ErrorBox} error=${error} onRetry=${reload} />` : null}
      ${data
        ? html`<a class="row row-action primary" href=${routeHref('/dir', { cwd: data.path })}>
              <span class="row-icon"><${Icon} name="check" /></span>
              <span class="row-text">
                <span class="row-title">使用此目录</span>
                <span class="row-sub">${prettyPath(data.path)}</span>
              </span>
            </a>
            ${data.entries.length ? html`<div class="section-label">子目录</div>` : null}
            ${data.entries.map(
              (e) => html`<a key=${e.path} class="row" href=${routeHref('/browse', { path: e.path })}>
                <span class="row-icon"><${Icon} name="folder" /></span>
                <span class="row-text"><span class="row-title">${e.name}</span></span>
                <${Icon} name="chevron" class="row-chevron" />
              </a>`,
            )}
            ${!data.entries.length ? html`<div class="placeholder">没有子目录</div>` : null}`
        : null}
    </div>
  </section>`;
}
