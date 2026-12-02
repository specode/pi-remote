// 小工具：时间、路径显示、类名拼接。

export const cx = (...parts) => parts.filter(Boolean).join(' ');

const rtf = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' });
const timeFmt = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
const dateFmt = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });
const fullFmt = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric' });

// ISO 字符串或毫秒时间戳 -> "3 分钟前" / "昨天 14:20" / "11月3日" / "2024/11/3"
export function relTime(value) {
  if (value == null) return '';
  const d = new Date(value);
  if (isNaN(d)) return '';
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 45) return '刚刚';
  if (diff < 3600) return rtf.format(-Math.round(diff / 60), 'minute');
  const today = new Date();
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  if (d.getTime() >= startOfToday) return rtf.format(-Math.round(diff / 3600), 'hour');
  if (d.getTime() >= startOfToday - 86400000) return '昨天 ' + timeFmt.format(d);
  if (d.getFullYear() === today.getFullYear()) return dateFmt.format(d);
  return fullFmt.format(d);
}

export function clockTime(value) {
  const d = new Date(value);
  return isNaN(d) ? '' : timeFmt.format(d);
}

// /Users/x/... 或 /home/x/... 显示为 ~/...
export function prettyPath(p) {
  if (!p) return '';
  return p.replace(/^\/(Users|home)\/[^/]+(?=\/|$)/, '~');
}

export function baseName(p) {
  if (!p) return '';
  const parts = p.replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || '/';
}

export function formatTokens(n) {
  if (n == null) return '—';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
}

export function formatDuration(ms) {
  if (ms == null) return '';
  if (ms < 1000) return ms + 'ms';
  if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + 's';
  return Math.floor(ms / 60000) + 'm' + Math.round((ms % 60000) / 1000) + 's';
}

const SAFE_IMAGE = /^image\/(png|jpeg|gif|webp)$/;
// 只为常见位图生成 data URL，避免把任意 MIME 塞进 src
export function imageDataUrl(block) {
  if (!block || typeof block.data !== 'string' || !SAFE_IMAGE.test(block.mimeType || '')) return null;
  return `data:${block.mimeType};base64,${block.data}`;
}

export function store(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

export function load(key, fallback = null) {
  try {
    const v = localStorage.getItem(key);
    return v == null ? fallback : JSON.parse(v);
  } catch {
    return fallback;
  }
}

// 复制文本。经 http 访问（非安全上下文）时没有 Clipboard API，退回 execCommand。
export async function copyText(text) {
  try {
    if (navigator.clipboard && isSecureContext) return await navigator.clipboard.writeText(text);
  } catch {}
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.appendChild(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  const ok = document.execCommand('copy');
  ta.remove();
  if (!ok) throw new Error('浏览器不允许复制');
}
