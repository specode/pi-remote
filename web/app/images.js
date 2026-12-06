// 消息里的图片框：缩略图（Thumb）与 Markdown 图片的挂载后处理。
// 状态：is-pending（等回复完成）→ is-loading → is-loaded / is-error；远程图片先是 is-remote 占位。
// 图片框高度固定（见 style.css），加载前后不改变行高，长历史里滚动不跳。
// 点按：已加载 / 加载中 → 查看器（viewer.js 按 data-viewer-src 收集同组图片）；失败 → 重试；远程占位 → 加载。
import { html, useState } from './html.js';
import { Icon } from './icons.js';
import { cx } from './util.js';

// 用户点按过的远程图片。重新渲染（流式更新、切换消息）后自动加载，不用再点
const approvedRemote = new Set();

const STATUS_REASON = {
  400: '路径无效',
  403: '没有权限读取',
  404: '文件不存在',
  413: '图片过大',
  415: '不是支持的图片格式',
};

// 加载失败的原因：同源地址用 HEAD 再问一次状态码（不下载内容）
export async function failureReason(url) {
  if (url.startsWith('data:')) return '图片数据无法解码';
  if (!url.startsWith('/')) return '远程地址无法访问或已失效';
  try {
    const r = await fetch(url, { method: 'HEAD', cache: 'no-store' });
    if (r.ok) return '图片无法解码';
    if (r.status === 404 && url.startsWith('/api/media/')) return '图片已不在打开的会话里，可重新打开会话';
    return STATUS_REASON[r.status] || `加载失败（HTTP ${r.status}）`;
  } catch {
    return '网络错误';
  }
}

// 重试时给同源地址加一个参数绕过失败缓存；data: 与远程地址保持原样
function retryUrl(url, n) {
  if (!n || !url.startsWith('/')) return url;
  return url + (url.includes('?') ? '&' : '?') + 'retry=' + n;
}

function frameLabel(state, alt, reason) {
  if (state === 'error') return `图片加载失败${reason ? '：' + reason : ''}，点按重试`;
  return '查看图片' + (alt ? '：' + alt : '');
}

/**
 * 消息、工具结果、输入框里的缩略图。
 * alt 用于读屏与占位；caption 是查看器底部的说明（没有有意义的说明时不传）。
 * optional：从工具参数里识别出的路径，加载失败就不显示（不当作错误）。
 * 调用方用 src 作 key，换图时重建组件。
 */
export function Thumb({ src, alt = '', caption, name, optional, class: cls }) {
  const [state, setState] = useState('loading');
  const [reason, setReason] = useState('');
  const [n, setN] = useState(0);
  if (optional && state === 'error') return null;
  const url = retryUrl(src, n);
  const onError = () => {
    setState('error');
    if (!optional) failureReason(src).then(setReason);
  };
  const retry = (e) => {
    e.stopPropagation();
    setReason('');
    setState('loading');
    setN(n + 1);
  };
  return html`<button
    type="button"
    class=${cx('img-frame', cls, 'is-' + state)}
    aria-label=${frameLabel(state, alt, reason)}
    title=${alt || name || undefined}
    data-viewer-src=${state === 'error' ? undefined : url}
    data-viewer-alt=${caption || undefined}
    data-viewer-name=${name || undefined}
    onClick=${state === 'error' ? retry : undefined}
  >
    <img
      loading="lazy"
      decoding="async"
      draggable="false"
      alt=""
      src=${url}
      onLoad=${() => setState('loaded')}
      onError=${onError}
    />
    ${state === 'error'
      ? html`<span class="img-note" aria-hidden="true">
          <${Icon} name="alert" size=${18} />
          <span>加载失败</span>
          ${reason ? html`<small>${reason}</small>` : null}
          <small>点按重试</small>
        </span>`
      : null}
  </button>`;
}

// ---------- Markdown 里的图片（innerHTML 渲染，挂载后用 DOM 接管） ----------

function setFrameState(f, state) {
  f.classList.remove('is-pending', 'is-loading', 'is-loaded', 'is-error', 'is-remote');
  f.classList.add('is-' + state);
}

function loadFrame(f, n = 0) {
  const img = f.querySelector('img');
  const src = f.dataset.imgSrc;
  if (!img || !src) return;
  const url = retryUrl(src, n);
  const alt = f.dataset.viewerAlt || '';
  setFrameState(f, 'loading');
  if (!f.dataset.inLink) f.dataset.viewerSrc = url;
  f.setAttribute('aria-label', frameLabel('loading', alt));
  const note = f.querySelector('.img-note');
  if (note) note.textContent = '';
  img.onload = () => setFrameState(f, 'loaded');
  img.onerror = () => {
    setFrameState(f, 'error');
    delete f.dataset.viewerSrc;
    f.dataset.retry = String(n + 1);
    f.setAttribute('aria-label', frameLabel('error', alt));
    failureReason(src).then((reason) => {
      if (!f.classList.contains('is-error') || !note) return;
      f.setAttribute('aria-label', frameLabel('error', alt, reason));
      const t = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
      note.replaceChildren(t('span', '加载失败'), t('small', reason), t('small', '点按重试'));
    });
  };
  img.src = url;
}

// 每次 innerHTML 更新后调用。live=false 表示这段文字还在流式生成，路径可能不完整，先不请求。
export function hydrateMarkdownImages(root, live) {
  if (!root) return;
  for (const f of root.querySelectorAll('.md-img')) {
    if (!f.classList.contains('is-pending') && !f.classList.contains('is-remote')) continue;
    if (f.dataset.kind === 'remote') {
      if (approvedRemote.has(f.dataset.imgSrc)) loadFrame(f);
    } else if (live || f.dataset.kind === 'data') loadFrame(f);
  }
}

// Markdown 容器上的点按：远程占位 -> 加载；失败 -> 重试；其余交给查看器
export function onMarkdownClick(e) {
  const f = e.target.closest?.('.md-img');
  if (!f) return;
  if (f.classList.contains('is-remote')) {
    e.preventDefault();
    e.stopPropagation();
    approvedRemote.add(f.dataset.imgSrc);
    loadFrame(f);
  } else if (f.classList.contains('is-error')) {
    e.preventDefault();
    e.stopPropagation();
    loadFrame(f, Number(f.dataset.retry) || 1);
  } else if (f.classList.contains('is-pending')) {
    e.stopPropagation();
  }
}
