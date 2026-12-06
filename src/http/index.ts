import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { extname, join } from 'node:path';
import { Sessions } from '../sessions/index.ts';
import { Catalog } from '../workers/catalog.ts';
import { Pool, type Host } from '../workers/index.ts';
import { HttpError, inside, type RecordData as R } from '../shared.ts';
import { Media, MEDIA_PATH, openLocalImage } from '../media/index.ts';

export type Access = { hostname: string; requireIdentity: boolean; login: string; directHosts?: string[] };
function source(req: IncomingMessage, cfg: Access) {
  const host = req.headers.host?.toLowerCase(),
    port = req.socket.localPort;
  const local = (cfg.directHosts ?? ['localhost', '127.0.0.1']).some(
    (h) => host === `${h}:${port}` || (port === 80 && host === h),
  );
  const remote = !!cfg.hostname && (host === cfg.hostname || host === `${cfg.hostname}:443`);
  if (!local && !remote) throw new HttpError(403, '不允许的 Host');
  const proxy = Object.keys(req.headers).some(
    (k) => k === 'forwarded' || k.startsWith('x-forwarded-') || k.startsWith('tailscale-'),
  );
  if (local && proxy) throw new HttpError(403, '代理访问必须使用 tailnet Host');
  if (remote && cfg.requireIdentity && (!cfg.login || req.headers['tailscale-user-login'] !== cfg.login))
    throw new HttpError(403, 'Tailnet 身份不匹配');
  const origin = req.headers.origin;
  const expected = local ? `http://${host}`.replace(/:80$/, '') : `https://${cfg.hostname}`;
  // Opening the site from another tab/app may be a cross-site navigation.
  // Only the read-only document shell gets that exception, never API calls.
  const documentNavigation =
    req.method === 'GET' &&
    ['/', '/index.html'].includes(req.url?.split('?')[0] ?? '') &&
    req.headers['sec-fetch-mode'] === 'navigate' &&
    req.headers['sec-fetch-dest'] === 'document';
  if (
    (origin !== undefined && origin !== expected) ||
    (req.headers['sec-fetch-site'] === 'cross-site' && !documentNavigation)
  )
    throw new HttpError(403, '不允许跨站访问');
}
function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
async function body(req: IncomingMessage): Promise<R> {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
    throw new HttpError(415, '需要 application/json');
  const chunks: Buffer[] = [];
  let len = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    len += chunk.length;
    if (len > 16 * 1024 * 1024) {
      req.resume();
      throw new HttpError(413, '请求体超过 16 MiB');
    }
    chunks.push(chunk);
  }
  let data;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, '无效 JSON');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, '需要 JSON 对象');
  return data;
}
function events(w: Host, res: ServerResponse, media: Media) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
    Connection: 'keep-alive',
  });
  let initialBacklog = 0;
  const write = (frame: string) => {
    if (res.destroyed) return;
    if (res.writableLength > initialBacklog + 4 * 1024 * 1024) {
      res.destroy();
      return;
    } // reconnect with a fresh snapshot instead of buffering forever
    res.write(frame);
  };
  // 消息里的 base64 图片换成 /api/media 引用，重连时不再重传历史里的图片
  const send = (type: string, data: R) =>
    write(`event: ${type}\ndata: ${JSON.stringify(type === 'rpc' ? media.event(data) : data)}\n\n`);
  w.inspectFile();
  write(`event: snapshot\ndata: ${JSON.stringify(media.externalize(w.buf.snapshot(w.id, w.cwd, w.info())))}\n\n`);
  initialBacklog = res.writableLength;
  res.once('drain', () => {
    initialBacklog = 0;
  });
  w.on('wire', send);
  w.attachClient();
  const timer = setInterval(() => send('ping', {}), 15000);
  res.once('close', () => {
    clearInterval(timer);
    w.off('wire', send);
    w.detachClient();
  });
}
const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};
async function staticFile(req: IncomingMessage, res: ServerResponse, web: string, pathname: string) {
  const root = await realpath(web),
    path = await realpath(join(root, pathname === '/' ? 'index.html' : pathname));
  if (!inside(root, path)) throw new HttpError(403, '静态路径越界');
  const s = await stat(path);
  if (!s.isFile()) throw new HttpError(404, '文件不存在');
  // Native ES modules use a trusted inline import map. Hash the static map,
  // not arbitrary inline scripts; keep script-src free of 'unsafe-inline'.
  const html = extname(path) === '.html' ? await readFile(path) : null;
  const hashes = [
    ...(html?.toString('utf8').matchAll(/<script\s+type=["']importmap["']\s*>([\s\S]*?)<\/script>/gi) ?? []),
  ].map(
    ([, map]) => "'sha256-" + createHash('sha256').update(map.replace(/\r\n?/g, '\n')).digest('base64') + "'",
  );
  const scriptSrc = ["'self'", ...hashes].join(' ');
  res.writeHead(200, {
    'Content-Type': mime[extname(path)] ?? 'application/octet-stream',
    'Content-Length': html?.length ?? s.size,
    'Cache-Control': 'no-cache',
    'Content-Security-Policy': `default-src 'self'; script-src ${scriptSrc}; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline'; form-action 'none'`,
  });
  if (req.method === 'HEAD') res.end();
  else if (html) res.end(html);
  else await pipeline(createReadStream(path), res);
}
// 图片响应共用的头：类型取自魔数；直接打开时也在沙箱里，不执行任何内容
function imageHead(req: IncomingMessage, res: ServerResponse, query: URLSearchParams, h: R) {
  const name = encodeURIComponent(h.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
  const fresh = req.headers['if-none-match'] === h.etag;
  res.writeHead(fresh ? 304 : 200, {
    ...(fresh ? {} : { 'Content-Type': h.mime, 'Content-Length': h.size }),
    ETag: h.etag,
    ...(h.mtime ? { 'Last-Modified': h.mtime.toUTCString() } : {}),
    'Cache-Control': h.cache,
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Content-Disposition': `${query.get('download') === '1' ? 'attachment' : 'inline'}; filename*=UTF-8''${name}`,
  });
  return fresh || req.method === 'HEAD';
}
async function localImage(req: IncomingMessage, res: ServerResponse, query: URLSearchParams) {
  const img = await openLocalImage(query.get('path'));
  try {
    // 同一路径的文件可能被重新生成：每次用 ETag 校验，未变化时只回 304
    if (imageHead(req, res, query, { ...img, cache: 'private, no-cache' })) return void res.end();
    await pipeline(img.file.createReadStream({ start: 0, end: img.size - 1, autoClose: false }), res);
  } finally {
    await img.file.close();
  }
}
function mediaImage(req: IncomingMessage, res: ServerResponse, query: URLSearchParams, media: Media, hash: string) {
  const found = media.get(hash);
  if (!found) throw new HttpError(404, '图片已不在打开的会话里，请重新打开会话');
  const ext = found.mime.slice(6).replace('jpeg', 'jpg');
  const h = { name: `image-${hash.slice(0, 12)}.${ext}`, mime: found.mime, size: found.bytes.length, etag: `"${hash}"` };
  // 内容地址：同一 URL 的内容永不变化
  if (imageHead(req, res, query, { ...h, cache: 'private, max-age=31536000, immutable' })) return void res.end();
  res.end(found.bytes);
}
const fsStatus: Record<string, number> = {
  ENOENT: 404,
  ENOTDIR: 404,
  ELOOP: 404,
  ENAMETOOLONG: 400,
  EACCES: 403,
  EPERM: 403,
};
export function httpService(sessions: Sessions, pool: Pool, web: string, cfg: Access) {
  const catalog = new Catalog(sessions, pool);
  const media = new Media(() => pool.workers.values());
  return createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      source(req, cfg);
      const raw = req.url ?? '/';
      let path: string;
      try {
        path = decodeURIComponent(raw.split('?')[0]);
      } catch {
        throw new HttpError(400, '无效 URL 编码');
      }
      if (
        !path.startsWith('/') ||
        path.startsWith('//') ||
        path.includes('\\') ||
        path.includes('\0') ||
        path.split('/').some((p) => p.startsWith('.'))
      )
        throw new HttpError(403, '无效请求路径');
      const query = new URLSearchParams(raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : '');
      const route = `${req.method} ${path}`;
      if (route === 'GET /api/dirs') return json(res, 200, { dirs: await catalog.dirs() });
      if (route === 'GET /api/browse') return json(res, 200, await sessions.browse(query.get('path')));
      if (route === 'GET /api/sessions') {
        const cwd = query.get('cwd') ?? '';
        return json(res, 200, { cwd, sessions: await catalog.sessions(cwd) });
      }
      if (route === 'POST /api/sessions/open')
        return json(res, 200, { workerId: (await catalog.open(await body(req))).id });
      if (route === 'GET /api/image' || route === 'HEAD /api/image') return await localImage(req, res, query);
      const mediaMatch = path.match(MEDIA_PATH);
      if (mediaMatch && (req.method === 'GET' || req.method === 'HEAD'))
        return mediaImage(req, res, query, media, mediaMatch[1]);
      const match = path.match(/^\/api\/workers\/([^/]+)\/(events|command|ui-response|models|ask|reload)$/);
      if (match) {
        const w = pool.get(match[1]);
        if (match[2] === 'events' && req.method === 'GET') return events(w, res, media);
        if (match[2] === 'models' && req.method === 'GET') return json(res, 200, await w.modelChoices());
        if (['command', 'ui-response', 'ask', 'reload'].includes(match[2]) && req.method === 'POST') {
          const b = await body(req);
          if (match[2] === 'command') {
            const r = await w.command(b);
            return json(res, 200, b.type === 'get_messages' ? media.externalize(r) : r);
          }
          if (match[2] === 'ask') await w.askAnswer(b);
          else if (match[2] === 'reload') await w.reload();
          else await w.answer(b);
          return json(res, 200, { ok: true });
        }
      }
      if (path.startsWith('/api/') || !['GET', 'HEAD'].includes(req.method ?? ''))
        throw new HttpError(404, '接口不存在');
      await staticFile(req, res, web, path);
    } catch (e) {
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = e instanceof HttpError ? e.status : (fsStatus[e.code] ?? 500);
      json(res, status, { error: e.message || '服务端错误' });
    }
  });
}
