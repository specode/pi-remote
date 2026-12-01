// 通用界面部件：顶栏、底部面板、提示条、加载/错误占位。
import { html, useEffect, useState } from './html.js';
import { Icon } from './icons.js';
import { cx } from './util.js';

// ---------- 顶栏 ----------
export function TopBar({ back, title, subtitle, children }) {
  return html`<header class="bar">
    ${back
      ? html`<a class="icon-btn" href=${back} aria-label="返回"><${Icon} name="back" /></a>`
      : html`<span class="bar-spacer"></span>`}
    <div class="bar-title">
      <div class="bar-main" title=${title}>${title}</div>
      ${subtitle ? html`<div class="bar-sub" title=${subtitle}>${subtitle}</div>` : null}
    </div>
    <div class="bar-actions">${children}</div>
  </header>`;
}

// ---------- 底部面板 ----------
// onClose 为空时不能通过点背景/Esc 关闭（用于必须作答的对话框也可以传 onClose=取消）
export function Sheet({ title, onClose, children, class: cls }) {
  useEffect(() => {
    if (!onClose) return;
    const onKey = (e) => e.key === 'Escape' && onClose();
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [onClose]);
  return html`<div class="sheet-layer" role="dialog" aria-modal="true" aria-label=${title || ''}>
    <div class="sheet-backdrop" onClick=${onClose || undefined}></div>
    <div class=${cx('sheet', cls)}>
      ${title || onClose
        ? html`<div class="sheet-head">
            <div class="sheet-title">${title}</div>
            ${onClose
              ? html`<button class="icon-btn" onClick=${onClose} aria-label="关闭"><${Icon} name="close" /></button>`
              : null}
          </div>`
        : null}
      <div class="sheet-body">${children}</div>
    </div>
  </div>`;
}

// ---------- 提示条 ----------
const toastListeners = new Set();
let toasts = [];
let toastSeq = 0;

export function toast(message, kind = 'info', ms) {
  const id = ++toastSeq;
  const t = { id, message: String(message), kind };
  toasts = [...toasts.slice(-3), t];
  toastListeners.forEach((fn) => fn(toasts));
  setTimeout(() => dismissToast(id), ms ?? (kind === 'error' ? 8000 : kind === 'warning' ? 6000 : 4000));
  return id;
}

export function dismissToast(id) {
  toasts = toasts.filter((t) => t.id !== id);
  toastListeners.forEach((fn) => fn(toasts));
}

export function Toasts() {
  const [list, setList] = useState(toasts);
  useEffect(() => {
    toastListeners.add(setList);
    return () => toastListeners.delete(setList);
  }, []);
  if (!list.length) return null;
  return html`<div class="toasts" aria-live="polite">
    ${list.map(
      (t) =>
        html`<button key=${t.id} class=${'toast toast-' + t.kind} onClick=${() => dismissToast(t.id)}>
          ${t.message}
        </button>`,
    )}
  </div>`;
}

// ---------- 占位 ----------
export function Loading({ text = '加载中…' }) {
  return html`<div class="placeholder"><span class="spinner"></span>${text}</div>`;
}

export function ErrorBox({ error, onRetry }) {
  return html`<div class="placeholder error">
    <div>${String(error?.message || error)}</div>
    ${onRetry ? html`<button class="btn" onClick=${onRetry}>重试</button>` : null}
  </div>`;
}

// 简单的数据加载 hook：返回 { data, error, loading, reload }
export function useLoad(fn, deps) {
  const [st, setSt] = useState({ data: null, error: null, loading: true });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    setSt((s) => ({ ...s, loading: true, error: null }));
    fn().then(
      (data) => alive && setSt({ data, error: null, loading: false }),
      (error) => alive && setSt({ data: null, error, loading: false }),
    );
    return () => {
      alive = false;
    };
  }, [...deps, tick]);
  return { ...st, reload: () => setTick((t) => t + 1) };
}
