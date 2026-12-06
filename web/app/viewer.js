// 应用内图片查看器：全屏查看、双指缩放 / 拖动、双击放大、左右切换、下滑 / 返回键 / Esc 关闭、保存与分享。
// 打开方式：点按任意带 data-viewer-src 的元素，按最近的 data-viewer-group 收集同组图片（文档顺序）。
// 手势用 Pointer Events 统一处理触屏和鼠标；变换直接写 style，不在每次移动时重新渲染。
import { html, useEffect, useLayoutEffect, useRef, useState } from './html.js';
import { Icon } from './icons.js';
import { toast } from './ui.js';
import { baseNameOf } from './image-src.js';

const MAX_SCALE = 8;
const DOUBLE_TAP_MS = 280;

let openFn = null;
let closeFn = null;
export function openViewer(items, index = 0) {
  openFn?.(items, index);
}

function collect(el) {
  const group = el.closest('[data-viewer-group]') || document.body;
  const els = [...group.querySelectorAll('[data-viewer-src]')];
  const items = els.map((x) => ({
    src: x.dataset.viewerSrc,
    alt: x.dataset.viewerAlt || '',
    name: x.dataset.viewerName || '',
  }));
  return { items, index: Math.max(0, els.indexOf(el)) };
}

function onDocumentClick(e) {
  if (e.defaultPrevented || !openFn) return;
  const el = e.target.closest?.('[data-viewer-src]');
  if (!el) return;
  e.preventDefault();
  const { items, index } = collect(el);
  openViewer(items, index);
}

// ---------- 保存与分享 ----------

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

function fileName(item, type) {
  if (item.name) return item.name;
  const ext = EXT[type] || 'png';
  const media = /^\/api\/media\/([0-9a-f]{12})/.exec(item.src);
  if (media) return `image-${media[1]}.${ext}`;
  if (/^https:/.test(item.src)) {
    const last = baseNameOf(new URL(item.src).pathname);
    if (last) return last;
  }
  return `image.${ext}`;
}

// data: URL 不能 fetch（CSP 的 connect-src 只允许同源），直接解码
function dataUrlBlob(url) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (!m) throw new Error('无法读取图片数据');
  const bin = atob(m[2]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: m[1] });
}

const blobs = new Map(); // src -> Blob，分享前预取，避免 await 之后丢掉用户手势
async function loadBlob(src) {
  if (blobs.has(src)) return blobs.get(src);
  let blob;
  if (src.startsWith('data:')) blob = dataUrlBlob(src);
  else {
    const r = await fetch(src);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    blob = await r.blob();
  }
  if (blobs.size > 8) blobs.delete(blobs.keys().next().value);
  blobs.set(src, blob);
  return blob;
}

const canShareFiles = () => typeof navigator.share === 'function' && typeof navigator.canShare === 'function';

async function shareItem(item) {
  try {
    if (/^https:/.test(item.src)) return await navigator.share({ url: item.src, title: item.alt || undefined });
    const blob = blobs.get(item.src) || (await loadBlob(item.src));
    const file = new File([blob], fileName(item, blob.type), { type: blob.type });
    if (!navigator.canShare({ files: [file] })) return toast('此浏览器不支持分享图片文件，请用“保存”', 'warning');
    await navigator.share({ files: [file] });
  } catch (e) {
    if (e?.name !== 'AbortError') toast('分享失败：' + (e?.message || e), 'error');
  }
}

function clickLink(href, download) {
  const a = document.createElement('a');
  a.href = href;
  if (download) a.download = download;
  else {
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  }
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function saveItem(item) {
  try {
    if (/^https:/.test(item.src)) return clickLink(item.src); // 远程图片：在新窗口打开，由浏览器保存
    if (item.src.startsWith('data:')) {
      const blob = dataUrlBlob(item.src);
      const url = URL.createObjectURL(blob);
      clickLink(url, fileName(item, blob.type));
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      return;
    }
    // 同源接口带 download=1 时以附件返回，文件名由服务端给出
    const u = new URL(item.src, location.href);
    u.searchParams.delete('retry');
    u.searchParams.set('download', '1');
    clickLink(u.pathname + u.search, item.name || fileName(item, ''));
  } catch (e) {
    toast('保存失败：' + (e?.message || e), 'error');
  }
}

// ---------- 查看器 ----------

export function ImageViewer() {
  const [view, setView] = useState(null); // { items, index }
  useEffect(() => {
    let pushed = false;
    let opener = null;
    openFn = (items, index) => {
      if (!items.length) return;
      opener = document.activeElement;
      setView({ items, index: Math.min(index, items.length - 1) });
      // 占一条历史记录：手机的返回键 / 返回手势关闭查看器，而不是离开对话
      if (!pushed) {
        history.pushState(history.state, '');
        pushed = true;
      }
    };
    const onPop = () => {
      if (!pushed) return;
      pushed = false;
      setView(null);
      opener?.focus?.({ preventScroll: true });
    };
    closeFn = () => (pushed ? history.back() : setView(null));
    document.addEventListener('click', onDocumentClick);
    addEventListener('popstate', onPop);
    return () => {
      openFn = closeFn = null;
      document.removeEventListener('click', onDocumentClick);
      removeEventListener('popstate', onPop);
    };
  }, []);
  if (!view) return null;
  return html`<${Viewer}
    items=${view.items}
    index=${view.index}
    onIndex=${(index) => setView((v) => v && { ...v, index })}
    onClose=${() => closeFn?.()}
  />`;
}

function Viewer({ items, index, onIndex, onClose }) {
  const item = items[index];
  const [status, setStatus] = useState('loading'); // loading | loaded | error
  const [retry, setRetry] = useState(0);
  const [chrome, setChrome] = useState(true);
  const rootRef = useRef();
  const stageRef = useRef();
  const imgRef = useRef();
  const closeRef = useRef();
  const T = useRef({ s: 1, x: 0, y: 0 }); // 缩放与平移
  const swipe = useRef({ x: 0, y: 0 }); // 未放大时的左右切换 / 下滑关闭位移
  const pointers = useRef(new Map());
  const gesture = useRef(null);
  const lastTap = useRef(null);
  const tapTimer = useRef(0);
  const hasPrev = index > 0;
  const hasNext = index < items.length - 1;
  const src = retry && item.src.startsWith('/') ? item.src + (item.src.includes('?') ? '&' : '?') + 'retry=v' + retry : item.src;

  const apply = (animate) => {
    const img = imgRef.current;
    if (!img) return;
    const { s, x, y } = T.current;
    const sw = swipe.current;
    img.style.transition = animate ? 'transform 0.22s ease-out' : 'none';
    img.style.transform = `translate3d(${x + sw.x}px, ${y + sw.y}px, 0) scale(${s})`;
    const root = rootRef.current;
    if (root) {
      root.style.setProperty('--viewer-dim', String(1 - Math.min(Math.abs(sw.y) / 500, 0.7)));
      root.style.setProperty('--viewer-fade', animate ? '0.22s' : '0s');
    }
  };
  const reset = (animate) => {
    T.current = { s: 1, x: 0, y: 0 };
    swipe.current = { x: 0, y: 0 };
    apply(animate);
  };
  const center = () => {
    const r = stageRef.current.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };
  // 放大后允许平移的范围：图片超出舞台的那一半
  const clampPan = () => {
    const img = imgRef.current;
    const st = stageRef.current;
    if (!img || !st) return;
    const t = T.current;
    const bx = Math.max(0, (img.offsetWidth * t.s - st.clientWidth) / 2);
    const by = Math.max(0, (img.offsetHeight * t.s - st.clientHeight) / 2);
    t.x = Math.min(bx, Math.max(-bx, t.x));
    t.y = Math.min(by, Math.max(-by, t.y));
  };
  // 以屏幕上的 (px, py) 为中心缩放到 ns
  const zoomAt = (ns, px, py, animate) => {
    const t = T.current;
    const c = center();
    ns = Math.min(MAX_SCALE, Math.max(1, ns));
    const qx = (px - c.x - t.x) / t.s;
    const qy = (py - c.y - t.y) / t.s;
    t.x = px - c.x - ns * qx;
    t.y = py - c.y - ns * qy;
    t.s = ns;
    if (ns === 1) t.x = t.y = 0;
    clampPan();
    apply(animate);
  };
  const go = (d) => {
    const j = index + d;
    if (j < 0 || j >= items.length) return reset(true);
    onIndex(j);
  };

  // 换图：复位变换与状态
  useLayoutEffect(() => {
    T.current = { s: 1, x: 0, y: 0 };
    swipe.current = { x: 0, y: 0 };
    setStatus('loading');
    setRetry(0);
    apply(false);
  }, [index, item.src]);

  // 预取相邻图片；可分享时预取当前图片的数据
  useEffect(() => {
    for (const j of [index - 1, index + 1]) if (items[j]) new Image().src = items[j].src;
  }, [index]);
  useEffect(() => {
    if (status === 'loaded' && canShareFiles() && !/^https:/.test(item.src)) loadBlob(item.src).catch(() => {});
  }, [status, item.src]);

  // 打开时把焦点移到关闭按钮；键盘操作
  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft') go(-1);
      else if (e.key === 'ArrowRight') go(1);
      else if (e.key === '+' || e.key === '=') zoomAt(T.current.s * 1.5, center().x, center().y, true);
      else if (e.key === '-') zoomAt(T.current.s / 1.5, center().x, center().y, true);
      else if (e.key === '0') reset(true);
      else if (e.key === 'Tab') {
        // 焦点留在查看器里
        const f = [...rootRef.current.querySelectorAll('button:not([disabled])')];
        if (!f.length) return;
        const i = f.indexOf(document.activeElement);
        if (e.shiftKey && i <= 0) (e.preventDefault(), f[f.length - 1].focus());
        else if (!e.shiftKey && i === f.length - 1) (e.preventDefault(), f[0].focus());
        return;
      } else return;
      e.preventDefault();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  });
  useEffect(() => () => clearTimeout(tapTimer.current), []);

  // ---- 手势 ----
  const pts = () => [...pointers.current.values()];
  const onPointerDown = (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('button')) return;
    stageRef.current.setPointerCapture?.(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const t = T.current;
    if (pointers.current.size === 2) {
      const [a, b] = pts();
      swipe.current = { x: 0, y: 0 };
      gesture.current = {
        kind: 'pinch',
        d0: Math.hypot(a.x - b.x, a.y - b.y) || 1,
        m0: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        s0: t.s,
        x0: t.x,
        y0: t.y,
      };
    } else if (pointers.current.size === 1) {
      gesture.current = { kind: 'press', sx: e.clientX, sy: e.clientY, x0: t.x, y0: t.y, t0: e.timeStamp, onImg: e.target === imgRef.current };
    }
  };
  const onPointerMove = (e) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    if (!g) return;
    const t = T.current;
    if (g.kind === 'pinch') {
      if (pointers.current.size < 2) return;
      const [a, b] = pts();
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const c = center();
      const ns = Math.min(MAX_SCALE * 1.2, Math.max(0.6, (g.s0 * d) / g.d0));
      const qx = (g.m0.x - c.x - g.x0) / g.s0;
      const qy = (g.m0.y - c.y - g.y0) / g.s0;
      t.s = ns;
      t.x = m.x - c.x - ns * qx;
      t.y = m.y - c.y - ns * qy;
      apply(false);
      return;
    }
    const dx = e.clientX - g.sx;
    const dy = e.clientY - g.sy;
    if (g.kind === 'press') {
      if (Math.hypot(dx, dy) < 8) return;
      g.kind = t.s > 1.01 ? 'pan' : Math.abs(dx) > Math.abs(dy) ? 'swipeX' : 'swipeY';
    }
    if (g.kind === 'pan') {
      t.x = g.x0 + dx;
      t.y = g.y0 + dy;
    } else if (g.kind === 'swipeX') {
      // 没有上一张 / 下一张时加阻尼
      swipe.current.x = (dx > 0 && !hasPrev) || (dx < 0 && !hasNext) ? dx * 0.3 : dx;
    } else if (g.kind === 'swipeY') {
      swipe.current.y = dy;
    }
    apply(false);
  };
  const endPointer = (e, cancelled) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.delete(e.pointerId);
    const g = gesture.current;
    if (!g) return;
    const t = T.current;
    if (g.kind === 'pinch') {
      if (pointers.current.size === 1) {
        // 松开一指后，剩下的手指继续拖动
        const [p] = pts();
        if (t.s > 1.01) gesture.current = { kind: 'pan', sx: p.x, sy: p.y, x0: t.x, y0: t.y, t0: e.timeStamp };
        else {
          gesture.current = { kind: 'done' };
          reset(true);
        }
        return;
      }
      gesture.current = null;
      if (t.s < 1.01) reset(true);
      else {
        if (t.s > MAX_SCALE) zoomAt(MAX_SCALE, center().x, center().y, true);
        clampPan();
        apply(true);
      }
      return;
    }
    gesture.current = null;
    if (cancelled) return reset(true);
    if (g.kind === 'done') return;
    const dx = e.clientX - g.sx;
    const dy = e.clientY - g.sy;
    const dt = Math.max(1, e.timeStamp - g.t0);
    if (g.kind === 'press') return tap(e, g.onImg);
    if (g.kind === 'pan') {
      clampPan();
      apply(true);
    } else if (g.kind === 'swipeX') {
      const fast = Math.abs(dx) / dt > 0.5;
      if ((dx < -70 || (fast && dx < -20)) && hasNext) go(1);
      else if ((dx > 70 || (fast && dx > 20)) && hasPrev) go(-1);
      else {
        swipe.current.x = 0;
        apply(true);
      }
    } else if (g.kind === 'swipeY') {
      if (Math.abs(dy) > 110 || (Math.abs(dy) / dt > 0.6 && Math.abs(dy) > 30)) onClose();
      else {
        swipe.current.y = 0;
        apply(true);
      }
    }
  };
  // 单击：点图片切换工具栏，点空白处关闭；双击：放大到点按处 / 复原
  const tap = (e, onImg) => {
    const prev = lastTap.current;
    const now = e.timeStamp;
    if (prev && now - prev.t < DOUBLE_TAP_MS && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 30) {
      clearTimeout(tapTimer.current);
      lastTap.current = null;
      if (T.current.s > 1.01) reset(true);
      else zoomAt(2.5, e.clientX, e.clientY, true);
      return;
    }
    lastTap.current = { t: now, x: e.clientX, y: e.clientY };
    clearTimeout(tapTimer.current);
    tapTimer.current = setTimeout(() => {
      lastTap.current = null;
      if (onImg || T.current.s > 1.01) setChrome((c) => !c);
      else onClose();
    }, DOUBLE_TAP_MS);
  };
  const onWheel = (e) => {
    e.preventDefault();
    zoomAt(T.current.s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)), e.clientX, e.clientY, false);
  };

  const share = canShareFiles() || (typeof navigator.share === 'function' && /^https:/.test(item.src));
  const remote = /^https:/.test(item.src);
  return html`<div
    class=${'viewer' + (chrome ? '' : ' chrome-hidden')}
    ref=${rootRef}
    role="dialog"
    aria-modal="true"
    aria-label="图片查看器"
  >
    <div class="viewer-backdrop"></div>
    <div
      class="viewer-stage"
      ref=${stageRef}
      onPointerDown=${onPointerDown}
      onPointerMove=${onPointerMove}
      onPointerUp=${(e) => endPointer(e, false)}
      onPointerCancel=${(e) => endPointer(e, true)}
      onWheel=${onWheel}
    >
      <img
        key=${index + ':' + item.src}
        ref=${imgRef}
        class=${'viewer-img is-' + status}
        src=${src}
        alt=${item.alt || ''}
        draggable="false"
        onLoad=${() => setStatus('loaded')}
        onError=${() => setStatus('error')}
      />
      ${status === 'loading' ? html`<div class="viewer-status"><span class="spinner"></span></div>` : null}
      ${status === 'error'
        ? html`<div class="viewer-status" role="alert">
            <div>图片加载失败</div>
            <button class="btn" onClick=${() => (setStatus('loading'), setRetry(retry + 1))}>重试</button>
          </div>`
        : null}
    </div>
    <div class="viewer-bar">
      <button class="viewer-btn" ref=${closeRef} onClick=${onClose} aria-label="关闭查看器">
        <${Icon} name="close" />
      </button>
      <div class="viewer-count" aria-live="polite">${items.length > 1 ? `${index + 1} / ${items.length}` : ''}</div>
      ${share
        ? html`<button class="viewer-btn" onClick=${() => shareItem(item)} aria-label="分享图片" disabled=${status !== 'loaded'}>
            <${Icon} name="share" />
          </button>`
        : null}
      <button
        class="viewer-btn"
        onClick=${() => saveItem(item)}
        aria-label=${remote ? '在新窗口打开原图' : '保存图片'}
        disabled=${status === 'error'}
      >
        <${Icon} name=${remote ? 'external' : 'download'} />
      </button>
    </div>
    ${hasPrev
      ? html`<button class="viewer-nav prev" onClick=${() => go(-1)} aria-label="上一张"><${Icon} name="back" /></button>`
      : null}
    ${hasNext
      ? html`<button class="viewer-nav next" onClick=${() => go(1)} aria-label="下一张"><${Icon} name="chevron" /></button>`
      : null}
    ${item.alt ? html`<div class="viewer-caption">${item.alt}</div>` : null}
  </div>`;
}
