import { isAbsolute, relative, sep } from 'node:path';

export type RecordData = Record<string, any>;
export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

// Input must already be decoded as UTF-8 by the stream. Split only on LF;
// don't repeatedly scan the prefix of a large incomplete message.
export class Lines {
  private parts: string[] = [];
  *push(chunk: string) {
    let i = 0,
      end: number;
    while ((end = chunk.indexOf('\n', i)) >= 0) {
      this.parts.push(chunk.slice(i, end));
      const line = this.parts.join('');
      this.parts = [];
      yield line.endsWith('\r') ? line.slice(0, -1) : line;
      i = end + 1;
    }
    if (i < chunk.length) this.parts.push(chunk.slice(i));
  }
}
