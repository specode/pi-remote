// 问卷界面状态 -> rpiv:ask-user:answer 的 answers。纯函数，便于单测。

/** 把界面状态转成 rpiv:ask-user:answer 的 answers；有未答的问题时返回 null。 */
export function buildAnswers(questions, picks) {
  const answers = [];
  for (let i = 0; i < questions.length; i++) {
    const p = picks[i] || {},
      text = (p.text || '').trim(),
      options = [...(p.options || [])].sort((a, b) => a - b);
    if (!options.length && !text) return null;
    const a = { questionIndex: i };
    if (questions[i].multiSelect) {
      if (options.length) a.optionIndexes = options;
      if (text) a.text = text;
    } else if (text && p.custom) a.text = text;
    else if (options.length) a.optionIndexes = options.slice(0, 1);
    else return null;
    answers.push(a);
  }
  return answers;
}
