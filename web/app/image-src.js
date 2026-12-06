// 图片来源的判定与改写：纯函数、无 DOM，便于在 Node 里单测。
//   data:image/(png|jpeg|gif|webp)  原样内联
//   https://…                         远程：只作占位，用户点按后才加载
//   http://…                          不加载（CSP 也不放行），只给链接
//   /abs、~/…、相对路径、file://       本机文件：改写到 /api/image，由服务端按魔数核对
// 其余协议（javascript:、blob:、data:image/svg+xml…）一律不当图片。

export const SAFE_IMAGE_MIME = /^image\/(png|jpeg|gif|webp)$/;
const MEDIA_URL = /^\/api\/media\/[0-9a-f]{64}$/;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;

// 消息里的图片块：base64（data）或服务端外置后的引用（mediaUrl）
export function imageBlockSrc(block) {
  if (!block || !SAFE_IMAGE_MIME.test(block.mimeType || '')) return null;
  if (typeof block.data === 'string' && block.data) return `data:${block.mimeType};base64,${block.data}`;
  if (typeof block.mediaUrl === 'string' && MEDIA_URL.test(block.mediaUrl)) return block.mediaUrl;
  return null;
}

export function localImageUrl(path) {
  return '/api/image?path=' + encodeURIComponent(path);
}

// POSIX 路径规范化：去掉 .、处理 ..、合并多余的 /（不访问文件系统，realpath 由服务端做）
export function normalizePath(p) {
  const out = [];
  for (const part of p.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return '/' + out.join('/');
}

// 绝对路径与 ~ 原样（规范化）；相对路径按会话工作目录解析。无法解析返回 null。
export function resolveLocalPath(p, cwd) {
  if (typeof p !== 'string' || !p || p.includes('\0') || /[\r\n]/.test(p)) return null;
  if (p === '~' || p.startsWith('~/')) return '~' + (p.length > 2 ? normalizePath(p.slice(1)) : '');
  if (p.startsWith('~')) return null; // ~user 不支持
  if (p.startsWith('/')) return normalizePath(p);
  if (typeof cwd !== 'string' || !cwd.startsWith('/')) return null;
  return normalizePath(cwd + '/' + p);
}

// Markdown 里的链接被 marked 做过百分号编码（中文、空格等），本机路径先解码；解码失败的片段保持原样
function decodePercent(s) {
  return s.replace(/(?:%[0-9a-f]{2})+/gi, (m) => {
    try {
      return decodeURIComponent(m);
    } catch {
      return m;
    }
  });
}

export function baseNameOf(p) {
  const parts = String(p).split('/');
  return parts[parts.length - 1] || '';
}

/**
 * 判定 <img src> 的来源：
 *   { kind: 'data', src } | { kind: 'local', path, src } | { kind: 'remote', url, host }
 *   | { kind: 'insecure', url } | { kind: 'blocked' }
 */
export function classifyImageSrc(raw, cwd) {
  let src = typeof raw === 'string' ? raw.trim() : '';
  if (!src) return { kind: 'blocked' };
  if (/^data:/i.test(src))
    return /^data:image\/(png|jpeg|gif|webp)[;,]/i.test(src) ? { kind: 'data', src } : { kind: 'blocked' };
  if (src.startsWith('//')) src = 'https:' + src;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(src);
  if (scheme) {
    const s = scheme[1].toLowerCase();
    let u;
    try {
      u = new URL(src);
    } catch {
      return { kind: 'blocked' };
    }
    if (s === 'https') return u.hostname ? { kind: 'remote', url: u.href, host: u.host } : { kind: 'blocked' };
    if (s === 'http') return { kind: 'insecure', url: u.href };
    if (s === 'file') {
      if (u.host && u.host !== 'localhost') return { kind: 'blocked' };
      const path = resolveLocalPath(decodePercent(u.pathname), null);
      return path ? { kind: 'local', path, src: localImageUrl(path) } : { kind: 'blocked' };
    }
    return { kind: 'blocked' };
  }
  const path = resolveLocalPath(decodePercent(src), cwd);
  return path ? { kind: 'local', path, src: localImageUrl(path) } : { kind: 'blocked' };
}

// ---------- 工具调用里提到的本机图片 ----------

// 只看结构化字段：键名表明是路径（path、file_path、savedPaths、outputPath…）、值是以图片扩展名结尾的
// 绝对 / ~ / 相对路径。不从自由文本里猜。显示时加载失败的就隐藏，所以误报只多一次请求。
const PATH_KEY = /path|file|saved|output|image|screenshot/i;
const MAX_PATHS = 8;

export function toolImagePaths({ args, details, cwd } = {}) {
  const out = [];
  const seen = new Set();
  const take = (v) => {
    if (out.length >= MAX_PATHS || typeof v !== 'string' || v.length > 1024 || !IMAGE_EXT.test(v)) return;
    if (/^[a-z][a-z0-9+.-]*:/i.test(v) && !/^file:/i.test(v)) return;
    const c = classifyImageSrc(/^file:/i.test(v) ? v : v.replace(/%/g, '%25'), cwd);
    if (c.kind !== 'local' || seen.has(c.path)) return;
    seen.add(c.path);
    out.push({ path: c.path, src: c.src, name: baseNameOf(c.path) });
  };
  const walk = (v, depth, keyed) => {
    if (out.length >= MAX_PATHS || depth > 4 || v == null) return;
    if (typeof v === 'string') return keyed && take(v);
    if (Array.isArray(v)) return v.slice(0, 50).forEach((x) => walk(x, depth + 1, keyed));
    if (typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v)) {
      if (k === 'content' || k === 'data') continue; // 正文与 base64 不是路径
      walk(x, depth + 1, PATH_KEY.test(k));
    }
  };
  walk(details, 0, false);
  walk(args, 0, false);
  return out;
}
