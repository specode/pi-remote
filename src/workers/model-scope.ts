import { posix } from 'node:path';

type Model = { provider: string; id: string; name?: string };
const levelSuffix = /:(off|minimal|low|medium|high|xhigh|max)$/;

// Pi 1.7.0 core/model-resolver: prefer a non-dated alias, then the greatest id.
// A bare best id offered by multiple usable providers includes each of them.
function fuzzy<T extends Model>(text: string, pool: T[]): T[] {
  const hits = pool.filter(m => m.id.toLowerCase().includes(text) || m.name?.toLowerCase().includes(text));
  const aliases = hits.filter(m => !/-\d{8}$/.test(m.id));
  const best = (aliases.length ? aliases : hits).sort((a, b) => b.id.localeCompare(a.id))[0];
  return best ? hits.filter(m => m.id === best.id) : [];
}

function reference<T extends Model>(text: string, models: T[], providers: string[], allowFuzzy: boolean): T[] {
  const lower = text.toLowerCase();
  if (!lower) return [];
  const raw = models.filter(m => m.id.toLowerCase() === lower);
  // Provider ids and model ids may themselves contain slashes.
  for (const provider of providers) {
    const prefix = provider.trim().toLowerCase(), slash = lower.indexOf('/', prefix.length);
    if (slash < 0 || lower.slice(0, slash).trim() !== prefix) continue;
    const rest = lower.slice(slash + 1).trim();
    if (!rest) continue;
    const pool = models.filter(m => m.provider === provider);
    const named = pool.find(m => m.id.toLowerCase() === rest) ?? raw.find(m => m.provider === provider)
      ?? (allowFuzzy ? fuzzy(rest, pool)[0] : undefined);
    if (named) return [named];
    break;
  }
  return raw.length || !allowFuzzy ? raw : fuzzy(lower, models);
}

// Node's POSIX glob matcher (minimatch underneath); use slash-aware matching on
// both forms, not a substring regex where '*' would also consume provider paths.
function globMatches<T extends Model>(pattern: string, models: T[]) {
  if (pattern.startsWith('#')) return [];
  const negation = pattern.match(/^!+/)?.[0].length ?? 0;
  // matchesGlob uses windowsPathsNoEscape even in POSIX mode. Translate
  // minimatch's escaped wildcard/bracket literals to bracket quoting.
  const glob = pattern.slice(negation).toLowerCase().replace(/\\(.)/g,
    (_, c) => '?*()[]{}'.includes(c) ? '[' + c + ']' : c);
  const match = (s: string) => posix.matchesGlob(s.toLowerCase(), glob) !== Boolean(negation % 2);
  return models.filter(m => match(`${m.provider}/${m.id}`) || match(m.id));
}

export function resolveScope<T extends Model>(patterns: string[], models: T[]): T[] {
  const scoped = new Map<string, T>();
  const providers = [...new Set(models.map(m => m.provider))].sort((a, b) => b.length - a.length);
  for (const pattern of patterns) {
    let matches: T[];
    if (/[*?\[]/.test(pattern)) {
      const glob = pattern.replace(levelSuffix, '');
      // e.g. bracketed-model[1m] is a literal id before it is a glob.
      matches = reference(glob.trim(), models, providers, false);
      if (!matches.length) {
        try { matches = globMatches(glob, models); } catch { continue; } // invalid glob
      }
    } else {
      // Try the whole id first (':' can be literal). Pi's lenient resolver
      // also retries an invalid thinking suffix with the default level.
      let text = pattern.trim();
      for (;;) {
        matches = reference(text, models, providers, true);
        const colon = text.lastIndexOf(':');
        if (matches.length || colon < 0) break;
        text = text.slice(0, colon);
      }
    }
    for (const model of matches) {
      const key = `${model.provider}\0${model.id}`;
      if (!scoped.has(key)) scoped.set(key, model);
    }
  }
  return [...scoped.values()];
}
