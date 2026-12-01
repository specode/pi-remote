// 模型输出的 Markdown -> 经 DOMPurify 过滤的 HTML。
// 额外约束：链接新窗口打开；不加载任何远程图片（防止模型借图片 URL 外带数据），改成链接。
import { Marked } from '../vendor/marked.js';
import DOMPurify from '../vendor/purify.js';

const marked = new Marked({ gfm: true, breaks: true, async: false });

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
  if (node.tagName === 'IMG') {
    const src = node.getAttribute('src') || '';
    if (!/^data:image\/(png|jpeg|gif|webp);/i.test(src)) {
      const a = node.ownerDocument.createElement('a');
      a.textContent = '[图片] ' + (node.getAttribute('alt') || src);
      if (/^https?:/i.test(src)) {
        a.setAttribute('href', src);
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
      }
      node.replaceWith(a);
    }
  }
});

const PURIFY_OPTS = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'iframe', 'video', 'audio', 'source'],
  FORBID_ATTR: ['style'],
};

const cache = new Map();
const CACHE_MAX = 400;

// useCache=false 用于流式中的半成品文本，避免缓存被大量中间版本占满
export function renderMarkdown(text, useCache = true) {
  if (!text) return '';
  const hit = useCache ? cache.get(text) : undefined;
  if (hit !== undefined) return hit;
  let out;
  try {
    out = DOMPurify.sanitize(marked.parse(text), PURIFY_OPTS);
  } catch {
    out = DOMPurify.sanitize(escapeHtml(text).replace(/\n/g, '<br>'));
  }
  if (!useCache) return out;
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(text, out);
  return out;
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
