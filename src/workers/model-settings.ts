import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

type Json = Record<string, unknown>;
// Fixed filenames only. Never follow a settings-file symlink into e.g. auth.json.
async function readObject(path: string): Promise<Json | undefined> {
  try {
    const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await f.stat()).isFile()) return undefined;
      const value = JSON.parse((await f.readFile('utf8')).replace(/^\uFEFF/, ''));
      return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
    } finally {
      await f.close();
    }
  } catch (e) {
    return e.code === 'ENOENT' ? {} : undefined;
  }
}

function projectTrusted(cwd: string, trust: Json | undefined, fallback: unknown) {
  if (!trust) return false;
  // Nearest saved decision wins. RPC cannot prompt; the default "ask" is not approval.
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (typeof trust[dir] === 'boolean') return trust[dir];
    if (dir === dirname(dir)) return fallback === 'always';
  }
}

export async function readModelSettings(cwd: string, agentDir = process.env.PI_CODING_AGENT_DIR || '~/.pi/agent') {
  agentDir = resolve(cwd, agentDir.replace(/^~(?=\/|$)/, () => homedir()));
  const [global, trust, dir] = await Promise.all([
    readObject(join(agentDir, 'settings.json')), readObject(join(agentDir, 'trust.json')), realpath(cwd).catch(() => cwd),
  ]);
  const project = projectTrusted(dir, trust, global?.defaultProjectTrust)
    ? await readObject(join(dir, '.pi', 'settings.json')) : undefined;
  const field = (key: string) => project && Object.hasOwn(project, key) ? project[key] : global?.[key];
  const patterns = field('enabledModels'), provider = field('defaultProvider'), id = field('defaultModel');
  return {
    patterns: Array.isArray(patterns) ? patterns.filter((v): v is string => typeof v === 'string') : [],
    defaultModel: typeof provider === 'string' && typeof id === 'string' ? { provider, id } : null,
  };
}
