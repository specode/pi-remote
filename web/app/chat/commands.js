// 斜杠命令：Pi 终端的内置命令在 RPC / 扩展通道里不可用，常用的由网页直接实现，
// 其余（设置、登录、会话树等）提示到电脑终端操作，避免被当成普通文本发给模型。
// 扩展命令、技能（/skill:x）和提示模板照常发给 Pi。纯函数，便于在 Node 里单测。

export const BUILTIN_COMMANDS = [
  { name: 'model', description: '切换模型，可直接带模型名', hint: '[模型]' },
  { name: 'thinking', description: '设置思考强度', hint: '[off|low|medium|high|xhigh]' },
  { name: 'name', description: '重命名会话', hint: '[名称]' },
  { name: 'compact', description: '压缩上下文，可附压缩说明', hint: '[说明]' },
  { name: 'session', description: '会话信息与用量' },
  { name: 'copy', description: '复制最后一条回复' },
  { name: 'new', description: '在此目录新建会话' },
  { name: 'resume', description: '打开此目录的其他会话' },
  { name: 'reload', description: '重新加载扩展、技能、提示模板' },
].map((c) => ({ ...c, source: 'builtin' }));

const BUILTIN = new Set(BUILTIN_COMMANDS.map((c) => c.name));
export const TERMINAL_ONLY = new Set(
  'settings scoped-models login logout llama tree fork clone import export share bug trust mcp hotkeys changelog quit'.split(' '),
);
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** "/model gpt" -> { name: 'model', args: 'gpt' }；不是斜杠命令返回 null。 */
export function parseSlash(text) {
  const m = /^\/([^\s/][^\s]*)(?:\s+([\s\S]*))?$/.exec(String(text || '').trim());
  return m ? { name: m[1], args: (m[2] || '').trim() } : null;
}

/** 判断输入如何处理：builtin（网页实现）、terminal（只能在电脑终端用）、null（照常发送）。 */
export function classifyInput(text, images = []) {
  const p = parseSlash(text);
  if (!p || images.length) return null;
  if (BUILTIN.has(p.name)) return { kind: 'builtin', ...p };
  if (TERMINAL_ONLY.has(p.name)) return { kind: 'terminal', ...p };
  return null;
}

/** 按名称找唯一匹配的模型：provider/id、id 或显示名（忽略大小写），再退到唯一的包含匹配。 */
export function matchModel(models, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return null;
  const keys = (m) => [`${m.provider}/${m.id}`, m.id, m.name].filter(Boolean).map((k) => String(k).toLowerCase());
  const exact = models.filter((m) => keys(m).includes(q));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  const partial = models.filter((m) => keys(m).some((k) => k.includes(q)));
  return partial.length === 1 ? partial[0] : null;
}

/** 补全列表：内置命令在前，其后是 Pi 报告的扩展命令、提示模板、技能。 */
export function completionList(piCommands, query) {
  const q = String(query || '').toLowerCase();
  const all = [...BUILTIN_COMMANDS, ...(piCommands || []).filter((c) => !BUILTIN.has(c.name))];
  const starts = all.filter((c) => c.name.toLowerCase().startsWith(q));
  const contains = all.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q));
  return [...starts, ...contains].slice(0, 40);
}
