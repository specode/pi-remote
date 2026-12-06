// 图片的两条出口，都只出位图内容（按魔数判定 png/jpeg/gif/webp，不信扩展名或声明的 MIME，不出 SVG）：
//   本机文件  GET /api/image?path=    模型回复或工具里提到的本机图片
//   消息图片  GET /api/media/<sha256>  快照和事件里 base64 图片块的外置引用
// 后者让 SSE 不再反复携带历史里的 base64（大会话的图片可达数百 MB），由浏览器按需、可缓存地加载。
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, stat, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { HttpError, type RecordData as R } from '../shared.ts';

export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const SAFE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** 按文件头判断图片类型；不是支持的位图返回 null。 */
export function sniffImage(head: Uint8Array): string | null {
  const at = (i: number, bytes: number[]) => bytes.every((b, j) => head[i + j] === b);
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (at(0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (at(0, [0x47, 0x49, 0x46, 0x38]) && (head[4] === 0x37 || head[4] === 0x39) && head[5] === 0x61)
    return 'image/gif';
  if (at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50])) return 'image/webp';
  return null;
}

// ---------- 本机文件 ----------

/** 请求里的路径 -> 绝对路径：接受绝对路径与 ~、~/…；相对路径由前端按会话目录解析后再传。 */
export function expandPath(raw: unknown, home = homedir()) {
  if (typeof raw !== 'string' || !raw || raw.length > 4096 || raw.includes('\0'))
    throw new HttpError(400, '无效的图片路径');
  const p = raw === '~' ? home : raw.startsWith('~/') ? join(home, raw.slice(2)) : raw;
  if (!isAbsolute(p)) throw new HttpError(400, '图片路径必须是绝对路径或以 ~/ 开头');
  return p;
}

export type LocalImage = {
  path: string;
  name: string;
  mime: string;
  size: number;
  etag: string;
  mtime: Date;
  file: FileHandle;
};

/** 打开一张本机图片。调用方负责关闭 file。不是普通文件、过大、不是支持的位图都会拒绝。 */
export async function openLocalImage(raw: unknown, home?: string): Promise<LocalImage> {
  const path = await realpath(expandPath(raw, home));
  // 先 stat 再 open：FIFO、设备文件不打开，避免阻塞或副作用；open 后再用 fstat 核对同一文件
  const before = await stat(path);
  if (!before.isFile()) throw new HttpError(404, '不是普通文件');
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const s = await file.stat();
    if (!s.isFile() || s.ino !== before.ino || s.dev !== before.dev) throw new HttpError(404, '文件已变化');
    if (s.size > MAX_IMAGE_BYTES) throw new HttpError(413, `图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024} MiB`);
    const head = Buffer.alloc(16);
    const { bytesRead } = await file.read(head, 0, 16, 0);
    const mime = sniffImage(head.subarray(0, bytesRead));
    if (!mime) throw new HttpError(415, '不是支持的图片格式（png/jpeg/gif/webp）');
    return {
      path,
      name: basename(path),
      mime,
      size: s.size,
      etag: `"${s.dev.toString(36)}-${s.ino.toString(36)}-${s.size.toString(36)}-${Math.floor(s.mtimeMs).toString(36)}"`,
      mtime: s.mtime,
      file,
    };
  } catch (e) {
    await file.close();
    throw e;
  }
}

// ---------- 消息里的 base64 图片 ----------

type Block = { type: 'image'; data: string; mimeType: string };
const isImageBlock = (v: R): v is Block =>
  v.type === 'image' && typeof v.data === 'string' && typeof v.mimeType === 'string' && SAFE_MIME.has(v.mimeType);
export const MEDIA_PATH = /^\/api\/media\/([0-9a-f]{64})$/;

/**
 * base64 图片块与内容地址之间的映射。不另存图片：查找时先看最近事件里出现过的块（有字节上限），
 * 再看弱引用索引，最后扫描各宿主的事件缓冲。所以只要图片还在某个打开的会话里就能取到。
 */
export class Media {
  private hashes = new WeakMap<object, string>();
  private events = new WeakMap<object, unknown>();
  private index = new Map<string, WeakRef<Block>>();
  private recent = new Map<string, Block>();
  private recentChars = 0;
  private hosts: () => Iterable<{ buf: { messages: R[]; streamingMessage: R | null; runningTools: Map<string, R> } }>;
  private budget: number;

  constructor(hosts: Media['hosts'], budget = 64 * 1024 * 1024) {
    this.hosts = hosts;
    this.budget = budget;
  }

  hash(b: Block) {
    let h = this.hashes.get(b);
    if (!h) {
      h = createHash('sha256').update(b.mimeType).update('\0').update(b.data, 'latin1').digest('hex');
      this.hashes.set(b, h);
    }
    return h;
  }

  /**
   * 返回把图片块换成 `{type:'image', mimeType, mediaUrl}` 的副本；没有图片的子树保持原引用。
   * remember：事件里的块不一定留在缓冲里（例如 tool_execution_end 的结果），短期记住以便随后取用。
   */
  externalize<T>(value: T, remember = false): T {
    const walk = (v: any): any => {
      if (!v || typeof v !== 'object') return v;
      if (Array.isArray(v)) {
        let out: any[] | null = null;
        for (let i = 0; i < v.length; i++) {
          const x = walk(v[i]);
          if (x !== v[i]) (out ??= v.slice())[i] = x;
        }
        return out ?? v;
      }
      if (isImageBlock(v)) {
        const h = this.hash(v);
        this.remember(h, v, remember);
        const { data: _data, ...rest } = v;
        return { ...rest, mediaUrl: '/api/media/' + h };
      }
      let out: R | null = null;
      for (const k of Object.keys(v)) {
        const x = walk(v[k]);
        if (x !== v[k]) (out ??= { ...v })[k] = x;
      }
      return out ?? v;
    };
    return walk(value);
  }

  /** 实时事件：同一事件对象会发给多个页面，结果按对象缓存。 */
  event<T extends object>(ev: T): T {
    let out = this.events.get(ev) as T | undefined;
    if (!out) this.events.set(ev, (out = this.externalize(ev, true)));
    return out;
  }

  private remember(h: string, b: Block, recent: boolean) {
    if (this.index.get(h)?.deref() !== b) {
      if (this.index.size > 20000) for (const [k, r] of this.index) if (!r.deref()) this.index.delete(k);
      this.index.set(h, new WeakRef(b));
    }
    if (!recent || this.recent.has(h) || b.data.length > this.budget) return;
    this.recent.set(h, b);
    this.recentChars += b.data.length;
    for (const [k, old] of this.recent) {
      if (this.recentChars <= this.budget) break;
      this.recent.delete(k);
      this.recentChars -= old.data.length;
    }
  }

  /** 按内容地址取图片：返回已核对魔数的字节与类型，找不到返回 null。 */
  get(hash: string): { mime: string; bytes: Buffer } | null {
    const block = this.recent.get(hash) ?? this.index.get(hash)?.deref() ?? this.scan(hash);
    if (!block) return null;
    const bytes = Buffer.from(block.data, 'base64');
    const mime = sniffImage(bytes.subarray(0, 16));
    if (!mime) throw new HttpError(415, '图片数据不是支持的格式');
    return { mime, bytes };
  }

  private scan(hash: string): Block | null {
    let found: Block | null = null;
    const visit = (v: any) => {
      if (found || !v || typeof v !== 'object') return;
      if (Array.isArray(v)) return v.forEach(visit);
      if (isImageBlock(v)) {
        if (this.hash(v) === hash) found = v;
        return;
      }
      for (const k of Object.keys(v)) visit(v[k]);
    };
    for (const h of this.hosts()) {
      visit(h.buf.messages);
      visit(h.buf.streamingMessage);
      for (const t of h.buf.runningTools.values()) visit(t.partialResult);
      if (found) {
        this.remember(hash, found, false);
        return found;
      }
    }
    return null;
  }
}
