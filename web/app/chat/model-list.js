export const isCurrent = (m, cur) => m.provider === cur?.provider && m.id === cur.id;

export function visibleModels(models, scoped, query, cur) {
  const rank = (m) => isCurrent(m, cur) ? 0 : m.isDefault ? 1 : 2;
  const terms = query.trim().toLowerCase().split(/\s+/);
  return models.filter(m => {
    if (scoped && m.scopeIndex == null) return false;
    const text = `${m.provider}/${m.id} ${m.name || ''}${m.isDefault ? ' default 默认' : ''}`.toLowerCase();
    return terms.every(term => text.includes(term));
  }).sort((a, b) => scoped ? a.scopeIndex - b.scopeIndex : rank(a) - rank(b) || a.provider.localeCompare(b.provider));
}
