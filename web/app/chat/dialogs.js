// 扩展对话框（select / confirm / input / editor）的底部面板，以及倒计时。
// 带 timeout 的对话框由 Pi 侧自行超时，这里只显示剩余时间，到点后把面板收起。
import { html, useEffect, useRef, useState } from '../html.js';
import { Sheet } from '../ui.js';

// 截止时间优先取服务端快照里的 dialogDeadlines（整页刷新后也准确）。
// 服务端没给时退回：以本页面第一次看到该 id 的时间 + timeout 计算；
// SSE 重连后快照会再次带上同一 id，用记下的时间继续倒计时（整页刷新后才会丢失）。
const firstSeen = new Map();

export function dialogDeadline(req, deadlines) {
  if (!req.timeout) return null;
  const fromServer = deadlines?.[req.id];
  if (Number.isFinite(fromServer)) return fromServer;
  if (!firstSeen.has(req.id)) firstSeen.set(req.id, Date.now());
  return firstSeen.get(req.id) + req.timeout;
}

function useCountdown(deadline, onExpire) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!deadline) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [deadline]);
  const left = deadline ? Math.max(0, deadline - now) : null;
  useEffect(() => {
    if (deadline && left === 0) onExpire?.();
  }, [left === 0]);
  return left;
}

export function ExtensionDialog({ req, deadlines, more, onRespond, onExpire }) {
  const deadline = dialogDeadline(req, deadlines);
  const left = useCountdown(deadline, onExpire);
  const [busy, setBusy] = useState(false);
  const send = async (body) => {
    if (busy) return;
    setBusy(true);
    try {
      await onRespond({ id: req.id, ...body });
    } finally {
      setBusy(false);
    }
  };
  const cancel = () => send({ cancelled: true });
  const title = req.title || { select: '请选择', confirm: '请确认', input: '请输入', editor: '编辑' }[req.method];

  return html`<${Sheet} title=${title} onClose=${cancel} class="dialog-sheet">
    ${left != null
      ? html`<div class="countdown">
          <div class="countdown-bar" style=${{ width: Math.min(100, (100 * left) / req.timeout) + '%' }}></div>
          <span>${Math.ceil(left / 1000)} 秒后自动${req.method === 'confirm' ? '取消' : '跳过'}</span>
        </div>`
      : null}
    ${req.message && req.method !== 'confirm' ? html`<p class="dialog-msg">${req.message}</p>` : null}
    ${req.method === 'select' ? html`<${SelectBody} req=${req} send=${send} busy=${busy} />` : null}
    ${req.method === 'confirm' ? html`<${ConfirmBody} req=${req} send=${send} busy=${busy} />` : null}
    ${req.method === 'input' ? html`<${TextBody} req=${req} send=${send} busy=${busy} multiline=${false} />` : null}
    ${req.method === 'editor' ? html`<${TextBody} req=${req} send=${send} busy=${busy} multiline=${true} />` : null}
    ${more > 0 ? html`<div class="muted small">还有 ${more} 个待回答</div>` : null}
  <//>`;
}

function SelectBody({ req, send, busy }) {
  const options = Array.isArray(req.options) ? req.options : [];
  return html`<div class="options">
    ${options.map(
      (o, i) => html`<button key=${i} class="option" disabled=${busy} onClick=${() => send({ value: optValue(o) })}>
        ${optLabel(o)}
      </button>`,
    )}
    <button class="btn ghost" disabled=${busy} onClick=${() => send({ cancelled: true })}>取消</button>
  </div>`;
}

// 文档里 options 是字符串数组；对对象形态做容错
const optValue = (o) => (typeof o === 'string' ? o : (o?.value ?? o?.label ?? JSON.stringify(o)));
const optLabel = (o) => (typeof o === 'string' ? o : (o?.label ?? o?.value ?? JSON.stringify(o)));

function ConfirmBody({ req, send, busy }) {
  return html`${req.message ? html`<p class="dialog-msg">${req.message}</p>` : null}
    <div class="btn-row">
      <button class="btn ghost" disabled=${busy} onClick=${() => send({ confirmed: false })}>否</button>
      <button class="btn primary" disabled=${busy} onClick=${() => send({ confirmed: true })}>是</button>
    </div>`;
}

function TextBody({ req, send, busy, multiline }) {
  const [value, setValue] = useState(multiline ? req.prefill || '' : '');
  const ref = useRef();
  useEffect(() => {
    // 手机上自动聚焦会立即弹出键盘遮住面板，只在精确指针设备上聚焦
    if (matchMedia('(pointer: fine)').matches) ref.current?.focus();
  }, []);
  const submit = (e) => {
    e?.preventDefault();
    send({ value });
  };
  return html`<form class="dialog-form" onSubmit=${submit}>
    ${multiline
      ? html`<textarea ref=${ref} class="input" rows="8" value=${value} onInput=${(e) => setValue(e.target.value)}></textarea>`
      : html`<input
          ref=${ref}
          class="input"
          value=${value}
          placeholder=${req.placeholder || ''}
          onInput=${(e) => setValue(e.target.value)}
          enterkeyhint="send"
        />`}
    <div class="btn-row">
      <button type="button" class="btn ghost" disabled=${busy} onClick=${() => send({ cancelled: true })}>取消</button>
      <button type="submit" class="btn primary" disabled=${busy}>确定</button>
    </div>
  </form>`;
}
