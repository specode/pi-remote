// 输入区：文本、图片、斜杠命令补全、发送/中断，运行中可选 steer / followUp。
import { html, useEffect, useMemo, useRef, useState } from '../html.js';
import { Icon } from '../icons.js';
import { toast } from '../ui.js';
import { cx, load, store } from '../util.js';
import { completionList } from './commands.js';

const MAX_SIDE = 2048; // 图片长边上限
const MAX_BYTES = 3 * 1024 * 1024; // 超过就重新编码
const DIRECT_TYPES = /^image\/(png|jpeg|gif|webp)$/;

export function Composer({
  draftKey,
  disabled,
  disabledReason,
  isRunning,
  supportsImages,
  inject,
  onSend,
  onAbort,
  getCommands,
}) {
  const [text, setText] = useState(() => load('draft:' + draftKey, ''));
  const [images, setImages] = useState([]);
  const [sending, setSending] = useState(false);
  const [mode, setMode] = useState(() => load('pi-remote:queueMode', 'steer'));
  const [commands, setCommands] = useState(null);
  const [sel, setSel] = useState(0);
  const taRef = useRef();
  const fileRef = useRef();
  const finePointer = useMemo(() => matchMedia('(pointer: fine)').matches, []);

  // 草稿按会话保存，切走再回来不丢
  useEffect(() => store('draft:' + draftKey, text || null), [text, draftKey]);
  useEffect(() => store('pi-remote:queueMode', mode), [mode]);

  // 扩展的 set_editor_text / 清空队列后恢复文本
  useEffect(() => {
    if (inject && inject.seq) {
      setText(inject.text ?? '');
      setTimeout(() => taRef.current?.focus(), 0);
    }
  }, [inject?.seq]);

  // 输入框随内容长高
  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, Math.round(innerHeight * 0.4)) + 'px';
  }, [text]);

  // ---- 斜杠命令补全 ----
  const slash = /^\/(\S*)$/.exec(text);
  useEffect(() => {
    if (slash && commands === null) {
      setCommands([]);
      getCommands().then(
        (list) => setCommands(list || []),
        (e) => {
          setCommands(null);
          toast('获取命令列表失败：' + e.message, 'error');
        },
      );
    }
  }, [!!slash]);
  // 内置命令立即可用；Pi 的命令列表加载完后补上
  const matches = useMemo(() => (slash ? completionList(commands || [], slash[1]) : []), [slash?.[1], commands]);
  useEffect(() => setSel(0), [slash?.[1]]);
  const pickCommand = (c) => {
    setText('/' + c.name + ' ');
    taRef.current?.focus();
  };

  // ---- 图片 ----
  const addFiles = async (files) => {
    const list = [...files].filter((f) => f.type.startsWith('image/'));
    if (!list.length) return;
    if (supportsImages === false) toast('当前模型可能不支持图片输入', 'warning');
    for (const f of list) {
      try {
        const img = await prepareImage(f);
        setImages((xs) => [...xs, img]);
      } catch (e) {
        toast(`无法读取图片 ${f.name}：${e.message || e}`, 'error');
      }
    }
  };
  const onPaste = (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.some((f) => f.type.startsWith('image/'))) {
      e.preventDefault();
      addFiles(files);
    }
  };

  // ---- 发送 ----
  const canSend = !disabled && !sending && (text.trim() || images.length);
  const send = async () => {
    if (!canSend) return;
    setSending(true);
    try {
      const keep = await onSend({
        text,
        images: images.map(({ data, mimeType }) => ({ type: 'image', data, mimeType })),
        mode: isRunning ? mode : null,
      });
      if (keep !== true) {
        setText('');
        setImages([]);
      }
    } catch (e) {
      toast('发送失败：' + (e.message || e), 'error');
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (e) => {
    if (matches.length) {
      if (e.key === 'ArrowDown') return e.preventDefault(), setSel((sel + 1) % matches.length);
      if (e.key === 'ArrowUp') return e.preventDefault(), setSel((sel - 1 + matches.length) % matches.length);
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) return e.preventDefault(), pickCommand(matches[sel]);
      if (e.key === 'Escape') return setText(text + ' ');
    }
    // 桌面：Enter 发送、Shift+Enter 换行；手机：回车换行，用按钮发送
    if (finePointer && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  };

  return html`<div class=${cx('composer', disabled && 'is-disabled')}>
    ${matches.length
      ? html`<div class="completions" role="listbox">
          ${matches.map(
            (c, i) => html`<button
              key=${c.name}
              class=${cx('completion', i === sel && 'sel')}
              role="option"
              aria-selected=${i === sel}
              onMouseDown=${(e) => e.preventDefault()}
              onClick=${() => pickCommand(c)}
            >
              <span class="completion-name">/${c.name}${c.hint ? html` <span class="muted">${c.hint}</span>` : null}</span>
              <span class="completion-desc">${c.description || sourceLabel(c.source)}</span>
            </button>`,
          )}
        </div>`
      : null}
    ${isRunning && !disabled
      ? html`<div class="mode-toggle" role="radiogroup" aria-label="运行中发送方式">
          <button role="radio" aria-checked=${mode === 'steer'} class=${cx(mode === 'steer' && 'on')} onClick=${() => setMode('steer')}>
            插入当前运行
          </button>
          <button role="radio" aria-checked=${mode === 'followUp'} class=${cx(mode === 'followUp' && 'on')} onClick=${() => setMode('followUp')}>
            排在后面
          </button>
        </div>`
      : null}
    ${images.length
      ? html`<div class="attachments" data-viewer-group>
          ${images.map(
            (img, i) => html`<div key=${img.id} class="attachment">
              <button
                type="button"
                class="attachment-view"
                data-viewer-src=${img.preview}
                data-viewer-alt=${img.name}
                aria-label=${'查看待发送的图片：' + img.name}
              >
                <img src=${img.preview} alt="" />
              </button>
              <button class="attachment-remove" aria-label=${'移除图片：' + img.name} onClick=${() => setImages(images.filter((_, j) => j !== i))}>
                <${Icon} name="close" size=${14} />
              </button>
            </div>`,
          )}
        </div>`
      : null}
    <div class="composer-row">
      <button class="icon-btn" aria-label="添加图片" disabled=${disabled} onClick=${() => fileRef.current?.click()}>
        <${Icon} name="image" />
      </button>
      <input
        ref=${fileRef}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange=${(e) => {
          addFiles(e.target.files);
          e.target.value = '';
        }}
      />
      <textarea
        ref=${taRef}
        class="composer-input"
        rows="1"
        placeholder=${disabled ? disabledReason || '' : isRunning ? '运行中，可继续输入…' : '输入消息，/ 查看命令'}
        disabled=${disabled}
        value=${text}
        onInput=${(e) => setText(e.target.value)}
        onKeyDown=${onKeyDown}
        onPaste=${onPaste}
        enterkeyhint=${finePointer ? 'send' : 'enter'}
      ></textarea>
      ${isRunning
        ? html`<button class="icon-btn round danger" aria-label="中断" onClick=${onAbort}><${Icon} name="stop" /></button>`
        : null}
      ${!isRunning || text.trim() || images.length
        ? html`<button class="icon-btn round primary" aria-label="发送" disabled=${!canSend} onClick=${send}>
            ${sending ? html`<span class="spinner small"></span>` : html`<${Icon} name="send" />`}
          </button>`
        : null}
    </div>
  </div>`;
}

function sourceLabel(s) {
  return { extension: '扩展命令', prompt: '提示模板', skill: '技能', builtin: '内置' }[s] || '';
}

let imgSeq = 0;

// 读取图片为 base64；过大或格式不常见（如 HEIC）时用 canvas 缩放并转成 JPEG
async function prepareImage(file) {
  let blob = file;
  let mimeType = file.type;
  if (!DIRECT_TYPES.test(mimeType) || file.size > MAX_BYTES || (await tooLarge(file))) {
    blob = await reencode(file);
    mimeType = 'image/jpeg';
  }
  const dataUrl = await readAsDataUrl(blob);
  const data = dataUrl.slice(dataUrl.indexOf(',') + 1);
  return { id: ++imgSeq, data, mimeType, preview: dataUrl, name: file.name || '图片' };
}

async function tooLarge(file) {
  if (file.type === 'image/gif') return false; // 保留动图
  try {
    const bmp = await createImageBitmap(file);
    const big = Math.max(bmp.width, bmp.height) > MAX_SIDE;
    bmp.close?.();
    return big;
  } catch {
    return false;
  }
}

async function reencode(file) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * scale);
  const h = Math.round(bmp.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; // 透明区域转 JPEG 时填白
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('编码失败'))), 'image/jpeg', 0.85),
  );
}

function readAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
