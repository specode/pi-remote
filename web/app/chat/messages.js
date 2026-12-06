// 消息流渲染：用户消息、助手正文、思考（默认折叠）、工具调用（一行摘要，可展开）。
import { html, useContext, useLayoutEffect, useMemo, useRef, useState } from '../html.js';
import { Component, createContext } from 'preact';
import { renderMarkdown } from '../markdown.js';
import { indexToolResults, messageText, collectToolCallIds } from './store.js';
import { cx, formatDuration, clockTime, formatTokens } from '../util.js';
import { imageBlockSrc, toolImagePaths } from '../image-src.js';
import { Thumb, hydrateMarkdownImages, onMarkdownClick } from '../images.js';
import { Icon } from '../icons.js';

// 会话工作目录：Markdown 里的相对图片路径按它解析
const CwdContext = createContext(null);

// props 浅比较不变就跳过渲染：已完成的消息对象在 reducer 里保持同一引用
class Pure extends Component {
  shouldComponentUpdate(next) {
    const a = this.props;
    for (const k in next) if (next[k] !== a[k]) return true;
    for (const k in a) if (!(k in next)) return true;
    return false;
  }
  render(props) {
    return props.render(props);
  }
}

export function MessageList({ messages, streaming, tools, isRunning, cwd }) {
  const toolResults = useMemo(() => indexToolResults(messages), [messages]);
  const callIds = useMemo(() => collectToolCallIds(messages, streaming), [messages, streaming]);
  const items = [];
  messages.forEach((m, i) => {
    if (!m) return;
    // 工具结果并入对应的工具调用里显示；找不到调用的（例如压缩后）单独显示
    if (m.role === 'toolResult' && callIds.has(m.toolCallId)) return;
    items.push(html`<${Pure}
      key=${i}
      render=${renderMessage}
      message=${m}
      toolResults=${toolResults}
      tools=${tools}
      isRunning=${isRunning}
    />`);
  });
  if (streaming)
    items.push(
      html`<${AssistantMessage}
        key="streaming"
        message=${streaming}
        toolResults=${toolResults}
        tools=${tools}
        isRunning=${isRunning}
        streaming=${true}
      />`,
    );
  // data-viewer-group：查看器在整段对话的图片之间左右切换
  return html`<${CwdContext.Provider} value=${cwd || null}>
    <div class="messages" data-viewer-group>${items}</div>
  <//>`;
}

function renderMessage(props) {
  const m = props.message;
  switch (m.role) {
    case 'user':
      return html`<${UserMessage} message=${m} />`;
    case 'assistant':
      return html`<${AssistantMessage} ...${props} />`;
    case 'toolResult':
      return html`<${ToolCall}
        call=${{ id: m.toolCallId, name: m.toolName, arguments: undefined }}
        result=${m}
        isRunning=${false}
      />`;
    case 'bashExecution':
      return html`<${BashMessage} message=${m} />`;
    case 'custom':
      if (m.display === false) return null;
      return html`<div class="msg msg-custom">
        <div class="msg-label">${m.customType || '扩展消息'}</div>
        <${Content} content=${m.content} />
      </div>`;
    case 'compactionSummary':
      return html`<details class="msg msg-summary">
        <summary>已压缩上下文${m.tokensBefore ? `（压缩前 ${formatTokens(m.tokensBefore)} tokens）` : ''}</summary>
        <${Markdown} text=${m.summary} />
      </details>`;
    case 'branchSummary':
      return html`<details class="msg msg-summary">
        <summary>分支摘要</summary>
        <${Markdown} text=${m.summary} />
      </details>`;
    case 'system':
      return null;
    default:
      return html`<details class="msg msg-summary">
        <summary>${m.role || '未知'} 消息</summary>
        <pre class="code">${safeJson(m)}</pre>
      </details>`;
  }
}

function Markdown({ text, streaming }) {
  const cwd = useContext(CwdContext);
  const ref = useRef();
  const out = renderMarkdown(text, !streaming, cwd);
  // innerHTML 更新后接管图片框；流式生成中的路径可能不完整，等这段文字完成再加载
  useLayoutEffect(() => hydrateMarkdownImages(ref.current, !streaming), [out, streaming]);
  return html`<div class="md" ref=${ref} onClick=${onMarkdownClick} dangerouslySetInnerHTML=${{ __html: out }}></div>`;
}

// 一行缩略图。多张时用固定大小的方格，加载前后宽度不变，换行位置也就不变
function ThumbRow({ items, class: cls }) {
  if (!items.length) return null;
  return html`<div class=${cx('msg-images', items.length > 1 && 'multi', cls)}>
    ${items.map((t, i) => html`<${Thumb} key=${i + ':' + t.src} ...${t} />`)}
  </div>`;
}

function blockThumbs(blocks) {
  const srcs = blocks.map(imageBlockSrc).filter(Boolean);
  return srcs.map((src, i) => ({ src, alt: srcs.length > 1 ? `图片 ${i + 1}` : '图片' }));
}

function Images({ blocks }) {
  return html`<${ThumbRow} items=${blockThumbs(blocks)} />`;
}

// user / custom 的 content：string 或 (text|image)[]
function Content({ content, plain }) {
  if (typeof content === 'string')
    return plain ? html`<div class="plain">${content}</div>` : html`<${Markdown} text=${content} />`;
  if (!Array.isArray(content)) return null;
  const text = messageText(content);
  return html`${text ? (plain ? html`<div class="plain">${text}</div>` : html`<${Markdown} text=${text} />`) : null}
    <${Images} blocks=${content.filter((b) => b && b.type === 'image')} />`;
}

function UserMessage({ message }) {
  return html`<div class="msg msg-user" title=${clockTime(message.timestamp)}>
    <div class="bubble"><${Content} content=${message.content} plain=${true} /></div>
  </div>`;
}

export function AssistantMessage({ message, toolResults, tools, isRunning, streaming }) {
  const blocks = Array.isArray(message.content) ? message.content : [];
  const lastIdx = blocks.length - 1;
  return html`<div class=${cx('msg msg-assistant', streaming && 'is-streaming')}>
    ${blocks.map((b, i) => {
      if (!b) return null;
      // 只有最后一块还在生成；前面的文字块已经完整，可以照常缓存和加载图片
      if (b.type === 'text')
        return b.text ? html`<${Markdown} key=${i} text=${b.text} streaming=${streaming && i === lastIdx} />` : null;
      if (b.type === 'thinking')
        return html`<${Thinking} key=${i} block=${b} active=${streaming && i === lastIdx} />`;
      if (b.type === 'toolCall')
        return html`<${ToolCall}
          key=${b.id || i}
          call=${b}
          result=${toolResults.get(b.id)}
          live=${tools[b.id]}
          isRunning=${isRunning}
          streaming=${streaming}
        />`;
      return null;
    })}
    ${streaming && !blocks.some(Boolean) ? html`<div class="typing"><span></span><span></span><span></span></div>` : null}
    ${message.stopReason === 'error'
      ? html`<div class="msg-error"><${Icon} name="alert" size=${16} /> ${message.errorMessage || '模型返回错误'}</div>`
      : null}
    ${message.stopReason === 'aborted' ? html`<div class="msg-note">已中断</div>` : null}
    ${message.stopReason === 'length' ? html`<div class="msg-note">输出达到长度上限</div>` : null}
  </div>`;
}

function Thinking({ block, active }) {
  const text = block.thinking || '';
  const label = block.redacted && !text ? '思考（已加密）' : active ? '思考中…' : '思考';
  return html`<details class="thinking">
    <summary>${label}${text && !active ? html`<span class="muted"> · ${text.length} 字</span>` : null}</summary>
    ${text ? html`<div class="thinking-body"><${Markdown} text=${text} streaming=${active} /></div>` : null}
  </details>`;
}

// ---------- 工具调用 ----------

const SUMMARY_KEYS = ['command', 'path', 'file_path', 'filePath', 'pattern', 'url', 'query', 'questions', 'prompt', 'description', 'code'];

function argSummary(args, partial) {
  if (args && typeof args === 'object') {
    for (const k of SUMMARY_KEYS) {
      const v = args[k];
      if (typeof v === 'string' && v) return oneLine(v);
      if (Array.isArray(v) && v.length) return oneLine(typeof v[0] === 'string' ? v[0] : JSON.stringify(v[0]));
    }
    for (const v of Object.values(args)) if (typeof v === 'string' && v) return oneLine(v);
  }
  if (partial) return oneLine(partial);
  return '';
}

function oneLine(s) {
  s = String(s).replace(/\s+/g, ' ').trim();
  return s.length > 120 ? s.slice(0, 120) + '…' : s;
}

function resultText(result) {
  if (!result) return '';
  const c = result.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c))
    return c
      .filter((b) => b && b.type === 'text')
      .map((b) => b.text)
      .join('\n');
  return '';
}

function safeJson(v) {
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

const MAX_SHOW = 20000;

function LongText({ text }) {
  const [all, setAll] = useState(false);
  if (!text) return null;
  const cut = !all && text.length > MAX_SHOW;
  return html`<pre class="code">${cut ? text.slice(0, MAX_SHOW) : text}</pre>
    ${cut
      ? html`<button class="link-btn" onClick=${() => setAll(true)}>显示全部（共 ${text.length} 字符）</button>`
      : null}`;
}

export function ToolCall({ call, result, live, isRunning, streaming }) {
  const [open, setOpen] = useState(false);
  let status;
  let isError = false;
  let duration = live?.durationMs;
  let output = result;
  if (result) {
    isError = !!result.isError;
    status = isError ? 'error' : 'ok';
  } else if (live?.phase === 'done') {
    isError = !!live.isError;
    status = isError ? 'error' : 'ok';
    output = live.result;
  } else if (live?.phase === 'running') {
    status = 'running';
    output = live.partialResult;
  } else if (streaming) {
    status = 'pending';
  } else if (isRunning) {
    status = 'running';
  } else {
    status = 'none';
  }
  const args = call.arguments;
  const hasArgs = args && typeof args === 'object' && Object.keys(args).length > 0;
  const summary = argSummary(args, call.partialArgs);
  const text = resultText(output);
  const images = Array.isArray(output?.content) ? output.content.filter((b) => b && b.type === 'image') : [];
  const cwd = useContext(CwdContext);
  // 结果里没有图片时，再看参数和 details 里结构化给出的本机图片路径（如图片工具的 savedPaths）
  // 只在成功结束后识别：运行中文件可能还没写完，或仍是上一次的内容
  const paths = useMemo(
    () => (images.length || status !== 'ok' ? [] : toolImagePaths({ args, details: output?.details, cwd })),
    [images.length, status, args, output?.details, cwd],
  );
  const thumbs = [
    ...blockThumbs(images),
    ...paths.map((p) => ({ src: p.src, alt: p.name, caption: p.path, name: p.name, optional: true })),
  ];

  return html`<div class=${cx('tool', 'tool-' + status, open && 'open')}>
    <button class="tool-head" onClick=${() => setOpen(!open)} aria-expanded=${open}>
      <span class="tool-status">${statusIcon(status)}</span>
      <span class="tool-name">${call.name || '工具'}</span>
      <span class="tool-summary">${summary}</span>
      ${duration != null ? html`<span class="tool-dur">${formatDuration(duration)}</span>` : null}
    </button>
    ${thumbs.length ? html`<div class="tool-thumbs"><${ThumbRow} items=${thumbs} class="in-tool" /></div>` : null}
    ${open
      ? html`<div class="tool-body">
          ${hasArgs
            ? html`<div class="tool-sec">参数</div><${LongText} text=${safeJson(args)} />`
            : call.partialArgs
              ? html`<div class="tool-sec">参数（生成中）</div><${LongText} text=${call.partialArgs} />`
              : null}
          ${text || images.length
            ? html`<div class="tool-sec">${status === 'running' ? '输出（进行中）' : isError ? '错误' : '输出'}</div>
                <${LongText} text=${text} />${images.length && !text ? html`<div class="muted">图片见上方</div>` : null}`
            : html`<div class="tool-sec muted">${status === 'none' ? '没有结果' : status === 'ok' ? '无文本输出' : '等待结果…'}</div>`}
        </div>`
      : null}
  </div>`;
}

function statusIcon(status) {
  if (status === 'running' || status === 'pending') return html`<span class="spinner small"></span>`;
  if (status === 'ok') return html`<${Icon} name="check" size=${16} />`;
  if (status === 'error') return html`<${Icon} name="alert" size=${16} />`;
  return html`<${Icon} name="tool" size=${16} />`;
}

function BashMessage({ message: m }) {
  return html`<details class="msg msg-summary">
    <summary><code>$ ${oneLine(m.command)}</code>${m.exitCode != null && m.exitCode !== 0 ? ` · 退出码 ${m.exitCode}` : ''}</summary>
    <${LongText} text=${m.output} />
  </details>`;
}
