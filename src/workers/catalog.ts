import { stat } from 'node:fs/promises';
import { Sessions } from '../sessions/index.ts';
import { HttpError, type RecordData } from '../shared.ts';
import { Pool } from './index.ts';

// Join the read-only index with live RPC state, including not-yet-persisted sessions.
export class Catalog {
  index: Sessions;
  pool: Pool;
  constructor(index: Sessions, pool: Pool) {
    this.index = index;
    this.pool = pool;
  }

  private live() {
    return [...this.pool.workers.values()].flatMap((w) =>
      !w.closing && w.file && w.buf.state.sessionId
        ? [
            {
              cwd: w.cwd,
              path: w.file,
              id: w.buf.state.sessionId,
              modified: w.created,
              name: w.buf.state.sessionName ?? null,
              firstMessage: null,
              running: w.buf.isRunning,
              workerId: w.id,
              host: w.kind,
              externallyModified: w.buf.externallyModified,
            },
          ]
        : [],
    );
  }

  dirs() {
    return this.index.dirs(this.live());
  }

  async sessions(cwd: string) {
    const rows = (await this.index.list(cwd)).map((h) => {
      const w = this.pool.find(h.path);
      w?.inspectFile();
      return {
        ...h,
        running: w?.buf.isRunning ?? false,
        workerId: w?.id ?? null,
        host: w?.kind ?? null,
        externallyModified: w ? w.buf.externallyModified : Date.now() - Date.parse(h.modified) < 30000,
      };
    });
    const listed = new Set(rows.map((s) => s.path));
    for (const { cwd: dir, ...item } of this.live())
      if (dir === cwd && !listed.has(item.path)) rows.push(item);
    return rows.sort((a, b) => b.modified.localeCompare(a.modified));
  }

  async open(b: RecordData) {
    if ('path' in b === 'cwd' in b) throw new HttpError(400, '必须指定 path 或 cwd 之一');
    if ('path' in b) {
      const w = typeof b.path === 'string' && this.pool.find(b.path);
      if (w) {
        w.inspectFile();
        if (!w.buf.externallyModified) return this.pool.open(w.cwd, b.path);
      }
      // 终端正在重新加载或接手这个会话（可能还没写入磁盘）：等它就绪
      const claimed = typeof b.path === 'string' && this.pool.claimed(b.path);
      if (claimed) {
        const h = await claimed;
        if (h && !h.closing) return h;
        if (h) return this.open(b);
      }
      const h = await this.index.sessionFile(b.path);
      if (!(await stat(h.cwd)).isDirectory()) throw new HttpError(400, '工作路径不是目录');
      return this.pool.open(h.cwd, h.path);
    }
    return this.pool.open(await this.index.newCwd(b.cwd), null);
  }
}
