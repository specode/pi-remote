import { createReadStream, constants } from 'node:fs';
import { open, readdir, stat, realpath, lstat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { HttpError, inside, Lines } from '../shared.ts';

type Header = { cwd: string; id: string; path: string; modified: string; stamp: string };
async function mapLimit<T, U>(items: T[], f: (t: T) => Promise<U>) {
  const out: U[] = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(items.length, 12) }, async () => {
      while (i < items.length) {
        const index = i++;
        out[index] = await f(items[index]);
      }
    }),
  );
  return out;
}
function absolute(path: unknown): asserts path is string {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0'))
    throw new HttpError(400, '需要绝对路径');
}

export class Sessions {
  root: string;
  storage: string;
  private headers = new Map<string, Header>();
  private details = new Map<string, { stamp: string; name: string | null; firstMessage: string | null }>();
  private scanning?: Promise<Header[]>;
  constructor(storage: string, root: string) {
    this.storage = resolve(storage);
    this.root = resolve(root);
  }

  private async header(path: string): Promise<Header> {
    const s = await lstat(path);
    if (!s.isFile()) throw new HttpError(403, '不是会话文件');
    const stamp = `${s.ino}:${s.size}:${s.mtimeMs}`;
    const cached = this.headers.get(path);
    if (cached?.stamp === stamp) return cached;
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const bytes = Buffer.alloc(65536);
      const { bytesRead } = await fd.read(bytes);
      const n = bytes.indexOf(10, 0);
      if (n < 0 && bytesRead === bytes.length) throw new HttpError(400, '会话头太长');
      let h;
      try {
        h = JSON.parse(bytes.toString('utf8', 0, n < 0 ? bytesRead : n));
      } catch {
        throw new HttpError(400, '无效的会话头');
      }
      if (h.type !== 'session' || typeof h.id !== 'string' || typeof h.cwd !== 'string' || !isAbsolute(h.cwd))
        throw new HttpError(400, '无效的会话头');
      const row = { path, cwd: h.cwd, id: h.id, stamp, modified: s.mtime.toISOString() };
      this.headers.set(path, row);
      return row;
    } finally {
      await fd.close();
    }
  }

  private async scan() {
    let buckets;
    try {
      buckets = await readdir(this.storage, { withFileTypes: true });
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
    const files = (
      await mapLimit(
        buckets.filter((d) => d.isDirectory()),
        async (d) => {
          const dir = join(this.storage, d.name);
          const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
          return entries.filter((f) => f.isFile() && f.name.endsWith('.jsonl')).map((f) => join(dir, f.name));
        },
      )
    ).flat();
    const rows = (await mapLimit(files, (f) => this.header(f).catch(() => null))).filter((r) => r !== null);
    const present = new Set(files);
    for (const key of this.headers.keys())
      if (!present.has(key)) {
        this.headers.delete(key);
        this.details.delete(key);
      }
    return rows;
  }
  all() {
    return (this.scanning ??= this.scan().finally(() => {
      this.scanning = undefined;
    }));
  }

  async dirs(extra: Pick<Header, 'path' | 'cwd' | 'modified'>[] = []) {
    const groups = new Map<string, { lastActivity: string; sessionCount: number }>();
    const disk = await this.all(),
      present = new Set(disk.map((h) => h.path));
    for (const h of [...disk, ...extra.filter((h) => !present.has(h.path))]) {
      const group = groups.get(h.cwd) ?? { lastActivity: h.modified, sessionCount: 0 };
      group.sessionCount++;
      if (h.modified > group.lastActivity) group.lastActivity = h.modified;
      groups.set(h.cwd, group);
    }
    const dirs = await mapLimit([...groups], async ([cwd, g]) => ({
      cwd,
      name: basename(cwd) || cwd,
      ...g,
      exists: await stat(cwd).then(
        (s) => s.isDirectory(),
        () => false,
      ),
      temp: /^\/(?:private\/)?(?:tmp|var\/(?:folders|tmp))(?:\/|$)/.test(cwd),
    }));
    return dirs.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  }

  private async detail(h: Header) {
    const cached = this.details.get(h.path);
    if (cached?.stamp === h.stamp) return cached;
    let name: string | null = null,
      firstMessage: string | null = null,
      sawUser = false;
    const lines = new Lines();
    const stream = createReadStream(h.path, {
      encoding: 'utf8',
      flags: constants.O_RDONLY | constants.O_NOFOLLOW,
    });
    for await (const chunk of stream)
      for (const line of lines.push(chunk)) {
        if (!line.includes('"session_info"') && (sawUser || !line.includes('"user"'))) continue;
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        } // ignore a torn append
        if (e.type === 'session_info') name = typeof e.name === 'string' ? e.name : null;
        if (!sawUser && e.type === 'message' && e.message?.role === 'user') {
          sawUser = true;
          const c = e.message.content;
          firstMessage =
            (typeof c === 'string'
              ? c
              : Array.isArray(c)
                ? c
                    .filter((b) => b?.type === 'text')
                    .map((b) => b.text)
                    .join(' ')
                : ''
            )
              .trim()
              .slice(0, 240) || null;
        }
      }
    const row = { stamp: h.stamp, name, firstMessage };
    this.details.set(h.path, row);
    return row;
  }
  async list(cwd: string) {
    absolute(cwd);
    const rows = await mapLimit(
      (await this.all()).filter((h) => h.cwd === cwd),
      async (h) => {
        try {
          const { name, firstMessage } = await this.detail(h);
          return { path: h.path, id: h.id, modified: h.modified, name, firstMessage };
        } catch (e) {
          if (e.code === 'ENOENT') return null;
          throw e;
        }
      },
    );
    return rows.filter((r) => r !== null).sort((a, b) => b.modified.localeCompare(a.modified));
  }
  async sessionFile(path: string) {
    absolute(path);
    const parts = relative(this.storage, path).split('/');
    if (!inside(this.storage, path) || parts.length !== 2 || !path.endsWith('.jsonl'))
      throw new HttpError(403, '会话文件越界');
    const base = await realpath(this.storage),
      file = await realpath(path);
    if (file !== join(base, ...parts)) throw new HttpError(403, '不允许符号链接会话文件');
    return this.header(join(this.storage, ...parts));
  }
  async browse(requested?: string | null) {
    const root = await realpath(this.root),
      candidate = requested ?? root;
    absolute(candidate);
    if (!inside(this.root, candidate) && !inside(root, candidate)) throw new HttpError(403, '超出浏览根目录');
    const path = await realpath(candidate);
    if (!inside(root, path)) throw new HttpError(403, '超出浏览根目录');
    const entries = (await readdir(path, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => ({ name: e.name, path: join(path, e.name) }));
    return {
      root,
      path,
      parent: path === root ? null : dirname(path),
      entries: entries.sort((a, b) => a.name.localeCompare(b.name)),
    };
  }
  async newCwd(cwd: string) {
    absolute(cwd);
    const path = await realpath(cwd);
    if (!(await stat(path)).isDirectory()) throw new HttpError(400, '工作路径不是目录');
    const root = await realpath(this.root).catch(() => null);
    if (!(root && inside(root, path)) && !(await this.all()).some((h) => h.cwd === cwd))
      throw new HttpError(403, '请选择浏览根目录内或已有会话的目录');
    return cwd;
  }
}
