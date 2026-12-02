// 回答电脑终端里 ask_user_question 弹出的问卷（最多 4 个问题，单选 / 多选，可自己输入）。
// 终端和这里谁先提交算谁的；另一边的问卷随之关闭。
import { html, useState } from '../html.js';
import { Sheet } from '../ui.js';
import { cx } from '../util.js';
import { buildAnswers } from './ask-answers.js';

export function AskSheet({ ask, more, onSubmit, onHide }) {
  const qs = ask.questions;
  const [picks, setPicks] = useState(() => qs.map(() => ({ options: [], text: '', custom: false })));
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (i, patch) => setPicks(picks.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  const toggle = (i, n) => {
    const q = qs[i],
      p = picks[i];
    if (q.multiSelect) set(i, { options: p.options.includes(n) ? p.options.filter((x) => x !== n) : [...p.options, n] });
    else set(i, { options: [n], custom: false });
  };
  const answers = buildAnswers(qs, picks);
  const submit = async (body) => {
    if (busy) return;
    setBusy(true);
    try {
      await onSubmit(body);
    } finally {
      setBusy(false);
    }
  };

  return html`<${Sheet} title="电脑终端在提问" onClose=${onHide} class="ask-sheet">
    <p class="muted small">在这里或电脑上回答都可以，先提交的生效。</p>
    ${qs.map(
      (q, i) => html`<fieldset key=${i} class="ask-q">
        <legend>
          ${q.header ? html`<span class="badge">${q.header}</span>` : null}
          <span class="ask-text">${q.question}</span>
          ${q.multiSelect ? html`<span class="muted small">（可多选）</span>` : null}
        </legend>
        <div class="options">
          ${(q.options || []).map((o, n) => {
            const on = picks[i].options.includes(n) && (q.multiSelect || !picks[i].custom);
            return html`<button
              key=${n}
              type="button"
              class=${cx('option', on && 'on')}
              role=${q.multiSelect ? 'checkbox' : 'radio'}
              aria-checked=${on}
              disabled=${busy}
              onClick=${() => toggle(i, n)}
            >
              <span class="model-title"><strong>${o.label}</strong>${on ? html`<span class="model-current">✓</span>` : null}</span>
              ${o.description ? html`<span class="muted small">${o.description}</span>` : null}
              ${o.hasPreview ? html`<span class="muted small">（含预览，详见电脑）</span>` : null}
            </button>`;
          })}
          <textarea
            class=${cx('input', 'ask-custom', (picks[i].custom || q.multiSelect) && picks[i].text.trim() && 'on')}
            rows="2"
            placeholder=${q.multiSelect ? '补充自己的回答（可选）' : '或自己输入回答'}
            value=${picks[i].text}
            disabled=${busy}
            onInput=${(e) => set(i, { text: e.target.value, custom: !!e.target.value.trim() })}
          ></textarea>
        </div>
      </fieldset>`,
    )}
    <details class="ask-note">
      <summary>给整组回答附一句备注</summary>
      <textarea class="input" rows="2" value=${note} onInput=${(e) => setNote(e.target.value)} disabled=${busy}></textarea>
    </details>
    <div class="btn-row">
      <button class="btn ghost" disabled=${busy} onClick=${() => submit({ toolCallId: ask.toolCallId, cancel: true })}>
        不回答
      </button>
      <button
        class="btn primary"
        disabled=${busy || !answers}
        onClick=${() => submit({ toolCallId: ask.toolCallId, answers, ...(note.trim() ? { globalNote: note.trim() } : {}) })}
      >
        提交${qs.length > 1 ? `（${qs.length} 题）` : ''}
      </button>
    </div>
    ${more > 0 ? html`<div class="muted small">还有 ${more} 组问题待回答</div>` : null}
  <//>`;
}
