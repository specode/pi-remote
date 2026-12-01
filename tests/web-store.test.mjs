// 前端对话状态（web/app/chat/store.js）的单元测试：纯函数，不依赖 DOM。
import test from 'node:test';
import assert from 'node:assert/strict';

const S = await import(new URL('../web/app/chat/store.js', import.meta.url));

const ask = (id, method = 'select', extra = {}) => ({
  type: 'extension_ui_request',
  id,
  method,
  title: 't',
  ...(method === 'select' ? { options: ['a', 'b'] } : {}),
  ...extra,
});

function snapshot(over = {}) {
  return {
    workerId: 'w1',
    cwd: '/x',
    sessionFile: '/s.jsonl',
    sessionId: 'sid',
    state: { thinkingLevel: 'medium', model: { id: 'm', provider: 'p' } },
    messages: [{ role: 'user', content: 'hi', timestamp: 1 }],
    streamingMessage: null,
    isRunning: false,
    pendingDialogs: [],
    statuses: {},
    widgets: {},
    exited: null,
    externallyModified: false,
    ...over,
  };
}

const upd = (assistantMessageEvent) => ({ type: 'message_update', usage: {}, assistantMessageEvent });

test('snapshot 重建：基础字段、对话框只保留需要作答的方法', () => {
  const s = S.fromSnapshot(
    snapshot({
      isRunning: true,
      statuses: { a: 'x' },
      pendingDialogs: [ask('d1'), ask('n1', 'notify', { message: 'm' })],
      streamingMessage: { role: 'assistant', content: [{ type: 'text', text: 'Hel' }], stopReason: 'pending' },
    }),
  );
  assert.equal(s.ready, true);
  assert.equal(s.sessionFile, '/s.jsonl');
  assert.equal(s.isRunning, true);
  assert.deepEqual(
    s.dialogs.map((d) => d.id),
    ['d1'],
  );
  assert.equal(s.statuses.a, 'x');
  assert.equal(s.streaming.content[0].text, 'Hel');
  assert.deepEqual(s.tools, {});
  assert.deepEqual(s.dialogDeadlines, {});
});

test('流式增量累积，message_end 以完整消息替换', () => {
  let s = S.fromSnapshot(
    snapshot({
      isRunning: true,
      streamingMessage: { role: 'assistant', content: [{ type: 'text', text: 'Hel' }], stopReason: 'pending' },
    }),
  );
  s = S.applyRpc(s, upd({ type: 'text_delta', contentIndex: 0, delta: 'lo ' }));
  assert.equal(s.streaming.content[0].text, 'Hello ');
  s = S.applyRpc(s, upd({ type: 'thinking_start', contentIndex: 2 }));
  assert.equal(s.streaming.content[1], null, '跳过的下标补空位');
  s = S.applyRpc(s, upd({ type: 'thinking_delta', contentIndex: 2, delta: 'hmm' }));
  assert.equal(s.streaming.content[2].thinking, 'hmm');
  s = S.applyRpc(s, upd({ type: 'thinking_end', contentIndex: 2, content: 'hmm!' }));
  assert.equal(s.streaming.content[2].thinking, 'hmm!');
  s = S.applyRpc(s, upd({ type: 'toolcall_start', contentIndex: 3, id: 'c1', toolName: 'bash' }));
  s = S.applyRpc(s, upd({ type: 'toolcall_delta', contentIndex: 3, delta: '{"comm' }));
  assert.equal(s.streaming.content[3].partialArgs, '{"comm');
  const call = { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } };
  s = S.applyRpc(s, upd({ type: 'toolcall_end', contentIndex: 3, toolCall: call }));
  assert.deepEqual(s.streaming.content[3], call);

  const before = s.messages;
  const final = { role: 'assistant', content: [{ type: 'text', text: 'Hello!' }], stopReason: 'toolUse', timestamp: 5 };
  s = S.applyRpc(s, { type: 'message_end', message: final });
  assert.equal(s.streaming, null);
  assert.equal(s.messages.at(-1), final);
  assert.equal(before.length, 1, '不原地修改旧状态');
});

test('快照里未完成的工具调用块（partialArgs）可继续累积', () => {
  let s = S.fromSnapshot(
    snapshot({
      isRunning: true,
      streamingMessage: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {}, partialArgs: '{"a"' }],
        stopReason: 'pending',
      },
    }),
  );
  s = S.applyRpc(s, upd({ type: 'toolcall_delta', contentIndex: 0, delta: ':1}' }));
  assert.equal(s.streaming.content[0].partialArgs, '{"a":1}');
});

test('没有 message_start 也能从 message_update 建立占位消息', () => {
  let s = S.fromSnapshot(snapshot());
  s = S.applyRpc(s, upd({ type: 'text_delta', contentIndex: 0, delta: 'x' }));
  assert.equal(s.streaming.role, 'assistant');
  assert.equal(s.streaming.content[0].text, 'x');
});

test('运行状态以 agent_start / agent_settled 为准', () => {
  let s = S.fromSnapshot(snapshot());
  s = S.applyRpc(s, { type: 'agent_start' });
  assert.equal(s.isRunning, true);
  s = S.applyRpc(s, { type: 'agent_end', messages: [], willRetry: true });
  assert.equal(s.isRunning, true, 'agent_end 之后仍可能重试或继续排队消息');
  s = S.applyRpc(s, { type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: 'e' });
  assert.equal(s.retry.attempt, 1);
  s = S.applyRpc(s, { type: 'agent_settled', aborted: false });
  assert.equal(s.isRunning, false);
  assert.equal(s.retry, null);
});

test('工具执行事件与 runningTools 快照恢复', () => {
  let s = S.fromSnapshot(
    snapshot({
      isRunning: true,
      runningTools: {
        c1: { toolName: 'bash', args: { command: 'ls' }, partialResult: { content: [{ type: 'text', text: 'a\n' }] } },
        c2: { toolName: 'read', args: { path: 'x' }, partialResult: null },
      },
    }),
  );
  assert.equal(s.tools.c1.phase, 'running');
  assert.equal(s.tools.c1.partialResult.content[0].text, 'a\n');
  assert.deepEqual(s.tools.c1.args, { command: 'ls' });
  assert.equal(s.tools.c2.phase, 'running');
  assert.equal(s.tools.c2.partialResult, undefined);

  s = S.applyRpc(s, {
    type: 'tool_execution_update',
    toolCallId: 'c1',
    toolName: 'bash',
    args: { command: 'ls' },
    partialResult: { content: [{ type: 'text', text: 'a\nb\n' }] },
  });
  assert.equal(s.tools.c1.partialResult.content[0].text, 'a\nb\n');
  s = S.applyRpc(s, {
    type: 'tool_execution_end',
    toolCallId: 'c1',
    toolName: 'bash',
    result: { content: [] },
    isError: false,
    durationMs: 3,
  });
  assert.equal(s.tools.c1.phase, 'done');
  assert.equal(s.tools.c1.durationMs, 3);

  // 重连拿到的新快照整体替换，不保留旧的实时状态
  s = S.fromSnapshot(snapshot());
  assert.deepEqual(s.tools, {});
});

test('dialogDeadlines 解析为毫秒；作答或 dialog_resolved 时一并移除', () => {
  const iso = '2030-01-01T00:00:10.000Z';
  let s = S.fromSnapshot(
    snapshot({
      pendingDialogs: [ask('d1', 'select', { timeout: 10000 }), ask('d2', 'confirm')],
      dialogDeadlines: { d1: iso, bad: 'not a date' },
    }),
  );
  assert.deepEqual(s.dialogDeadlines, { d1: Date.parse(iso) });
  s = S.removeDialog(s, 'd1');
  assert.deepEqual(
    s.dialogs.map((d) => d.id),
    ['d2'],
  );
  assert.deepEqual(s.dialogDeadlines, {});
  s = S.applyWorker(s, { type: 'dialog_resolved', id: 'd2' });
  assert.equal(s.dialogs.length, 0);
});

test('扩展 UI 请求：对话框去重、状态行与文本块的设置和清除', () => {
  let s = S.fromSnapshot(snapshot());
  s = S.applyRpc(s, ask('d', 'confirm'));
  s = S.applyRpc(s, ask('d', 'confirm'));
  assert.equal(s.dialogs.length, 1);
  s = S.applyRpc(s, { type: 'extension_ui_request', id: 'x', method: 'setStatus', statusKey: 'k', statusText: 'hi' });
  assert.equal(s.statuses.k, 'hi');
  s = S.applyRpc(s, { type: 'extension_ui_request', id: 'y', method: 'setStatus', statusKey: 'k' });
  assert.equal('k' in s.statuses, false);
  s = S.applyRpc(s, { type: 'extension_ui_request', id: 'z', method: 'setWidget', widgetKey: 'w', widgetLines: ['a'] });
  assert.deepEqual(s.widgets.w.widgetLines, ['a']);
  s = S.applyRpc(s, { type: 'extension_ui_request', id: 'z2', method: 'setWidget', widgetKey: 'w' });
  assert.equal('w' in s.widgets, false);
  const same = S.applyRpc(s, { type: 'extension_ui_request', id: 'n', method: 'notify', message: 'm' });
  assert.equal(same, s, 'notify 不改变持久状态');
});

test('会话信息、队列、压缩事件', () => {
  let s = S.fromSnapshot(snapshot());
  s = S.applyRpc(s, { type: 'session_info_changed', name: 'N' });
  assert.equal(s.session.sessionName, 'N');
  s = S.applyRpc(s, { type: 'session_info_changed' });
  assert.equal('sessionName' in s.session, false);
  s = S.applyRpc(s, { type: 'thinking_level_changed', level: 'high' });
  assert.equal(s.session.thinkingLevel, 'high');
  s = S.applyRpc(s, { type: 'queue_update', steering: ['a'], followUp: ['b'] });
  assert.deepEqual(s.queue, { steering: ['a'], followUp: ['b'] });
  s = S.applyRpc(s, { type: 'compaction_start', reason: 'manual' });
  assert.equal(s.compaction.reason, 'manual');
  s = S.applyRpc(s, { type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false });
  assert.equal(s.compaction, null);
});

test('worker 事件：退出与外部修改', () => {
  let s = S.fromSnapshot(snapshot({ isRunning: true, pendingDialogs: [ask('d1')] }));
  s = S.applyWorker(s, { type: 'externally_modified' });
  assert.equal(s.externallyModified, true);
  s = S.applyWorker(s, { type: 'exited', code: 1, signal: null, stderrTail: 'boom' });
  assert.deepEqual(s.exited, { code: 1, signal: null, stderrTail: 'boom' });
  assert.equal(s.isRunning, false);
  assert.equal(s.dialogs.length, 0);
});

test('工具结果索引与文本提取', () => {
  const msgs = [
    { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'x', arguments: {} }] },
    { role: 'toolResult', toolCallId: 'c1', toolName: 'x', content: [], isError: false },
  ];
  assert.equal(S.indexToolResults(msgs).get('c1'), msgs[1]);
  assert.deepEqual([...S.collectToolCallIds(msgs, null)], ['c1']);
  assert.equal(S.messageText('a'), 'a');
  assert.equal(
    S.messageText([
      { type: 'text', text: 'a' },
      { type: 'image', data: '', mimeType: 'image/png' },
      { type: 'text', text: 'b' },
    ]),
    'a\nb',
  );
});
