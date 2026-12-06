// 模型输出的 Markdown -> 经 DOMPurify 过滤的 HTML。
// 额外约束：链接新窗口打开；图片只经下面的钩子决定去向（见 image-src.js）：
//   本机路径改写到 /api/image；data: 位图保留；https 远程图片只出占位，用户点按后才加载
//   （防止模型借图片 URL 外带数据）；其余改成链接文字。
// 钩子之后再把图片包成统一的图片框（加载中 / 失败 / 远程占位），由 images.js 在挂载后接管。
import { Marked } from '../vendor/marked.js';
import DOMPurify from '../vendor/purify.js';
import { classifyImageSrc, baseNameOf } from './image-src.js';

const marked = new Marked({ gfm: true, breaks: true, async: false });

// DOMPurify 会在钩子之前删掉 file: 等它不认识的 src，先记下原值
const originalSrc = new WeakMap();
let renderCwd = null;

DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
  if (node.tagName === 'IMG' && data.attrName === 'src') originalSrc.set(node, data.attrValue);
});

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
  // 除 img 外，任何元素都不保留会自动发起请求的 src
  if (node.tagName !== 'IMG') {
    if (node.hasAttribute('src')) node.removeAttribute('src');
    return;
  }
  const raw = originalSrc.has(node) ? originalSrc.get(node) : node.getAttribute('src');
  const c = classifyImageSrc(raw, renderCwd);
  node.removeAttribute('src');
  if (c.kind === 'data' || c.kind === 'local' || c.kind === 'remote') {
    // 标记只能由这里写入：PURIFY_OPTS 不允许模型输出 data-* 属性
    node.setAttribute('data-pr-kind', c.kind);
    node.setAttribute('data-pr-src', c.kind === 'remote' ? c.url : c.src);
    if (c.kind === 'local') node.setAttribute('data-pr-name', baseNameOf(c.path));
    if (c.kind === 'remote') node.setAttribute('data-pr-host', c.host);
    return;
  }
  const a = node.ownerDocument.createElement('a');
  a.textContent = '[图片] ' + (node.getAttribute('alt') || raw || '');
  if (c.kind === 'insecure') {
    a.setAttribute('href', c.url);
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
  }
  node.replaceWith(a);
});

const PURIFY_OPTS = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'iframe', 'video', 'audio', 'source', 'picture'],
  // srcset / background / poster 都会按 img-src 自动加载远程资源
  FORBID_ATTR: ['style', 'srcset', 'sizes', 'background', 'poster', 'ping'],
  ALLOW_DATA_ATTR: false,
};
const PURIFY_FRAGMENT = { ...PURIFY_OPTS, RETURN_DOM_FRAGMENT: true };

// 把钩子标记过的 <img> 包成图片框，再序列化。直接在 DOMPurify 的惰性文档里改它的结果，
// 不额外解析一遍 HTML，也不触发任何加载；框里的 <img> 不设 src，挂载后由 images.js 设置。
function decorateAndSerialize(frag) {
  const doc = frag.ownerDocument;
  for (const img of frag.querySelectorAll('img[data-pr-kind]')) {
    const kind = img.getAttribute('data-pr-kind');
    const src = img.getAttribute('data-pr-src');
    const alt = img.getAttribute('alt') || '';
    const inLink = !!img.closest('a');
    // 链接里的图片不能再嵌按钮：用 span，点按时仍按链接处理（远程占位与失败重试除外）
    const frame = doc.createElement(inLink ? 'span' : 'button');
    if (!inLink) frame.setAttribute('type', 'button');
    frame.className = 'img-frame md-img is-pending' + (kind === 'remote' ? ' is-remote' : '');
    frame.dataset.kind = kind;
    frame.dataset.imgSrc = src;
    if (inLink) frame.dataset.inLink = '1';
    if (alt) frame.dataset.viewerAlt = alt;
    const name = img.getAttribute('data-pr-name');
    if (name) frame.dataset.viewerName = name;
    const host = img.getAttribute('data-pr-host') || '';
    frame.setAttribute(
      'aria-label',
      kind === 'remote' ? `加载远程图片：${host}${alt ? '，' + alt : ''}` : '图片' + (alt ? '：' + alt : ''),
    );
    // 名称由外层按钮的 aria-label 给出，图片本身按装饰处理，避免读屏重复
    const el = doc.createElement('img');
    el.setAttribute('alt', '');
    if (img.title) el.setAttribute('title', img.title);
    el.setAttribute('loading', 'lazy');
    el.setAttribute('decoding', 'async');
    el.setAttribute('draggable', 'false');
    frame.appendChild(el);
    const note = doc.createElement('span');
    note.className = 'img-note';
    note.setAttribute('aria-hidden', 'true');
    if (kind === 'remote') {
      const t = doc.createElement('span');
      t.textContent = '点按加载远程图片';
      const h = doc.createElement('small');
      h.textContent = host;
      note.append(t, h);
    }
    frame.appendChild(note);
    img.replaceWith(frame);
  }
  const box = doc.createElement('div');
  box.appendChild(frag);
  return box.innerHTML;
}

const cache = new Map();
const CACHE_MAX = 400;

// useCache=false 用于流式中的半成品文本，避免缓存被大量中间版本占满。
// cwd 用于解析相对路径的图片，结果按 cwd 分别缓存。
export function renderMarkdown(text, useCache = true, cwd = null) {
  if (!text) return '';
  const key = (cwd || '') + '\0' + text;
  const hit = useCache ? cache.get(key) : undefined;
  if (hit !== undefined) return hit;
  let out;
  renderCwd = cwd;
  try {
    out = decorateAndSerialize(DOMPurify.sanitize(marked.parse(text), PURIFY_FRAGMENT));
  } catch {
    out = DOMPurify.sanitize(escapeHtml(text).replace(/\n/g, '<br>'));
  } finally {
    renderCwd = null;
  }
  if (!useCache) return out;
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, out);
  return out;
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
