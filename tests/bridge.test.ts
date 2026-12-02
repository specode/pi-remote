import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, writeFile, rm, appendFile, realpath } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { Pool, Worker } from '../src/workers/index.ts';
import { BridgeServer } from '../src/bridge/index.ts';
import { TerminalHost } from '../src/bridge/terminal.ts';
import { fileChangedElsewhere, lastLine } from '../extension/bridge.ts';
import { QueueTracker, toWireEvent } from '../extension/rpc.ts';
import { FakeTerminal } from './fake-terminal.ts';

process.env.PI_CODING_AGENT_DIR = './fake-agent';
const fake = join(import.meta.dirname, 'fake-pi.mjs');

async function until(f: () => unknown, ms = 3000) {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await sleep(10);
  assert.ok(f(), 'deadline expired');
}
async function setup(t) {
  const d = await realpath(await mkdtemp(join(tmpdir(), 'pr-bridge-')));
  const file = join(d, 'demo.jsonl');
  await writeFile(file, JSON.stringify({ type: 'session', id: 'term-session', cwd: d }) + '\n');
  const pool = new Pool({ executable: process.execPath, prefix: [fake], graceMs: 100, pollMs: 50, claimMs: 2000 });
  const bridge = new BridgeServer(pool, join(d, 'b.sock'));
  assert.equal(await bridge.listen(), true);
  const terminals: FakeTerminal[] = [];
  const terminal = () => {
    const x = new FakeTerminal(d, file, bridge.path);
    terminals.push(x);
    return x;
  };
  t.after(async () => {
    for (const x of terminals) x.quit();
    await bridge.close();
    await pool.close();
    await rm(d, { recursive: true, force: true });
  });
  const hostOf = () => pool.find(file);
  return { d, file, pool, bridge, terminal, hostOf };
}

test('终端成为宿主：手机打开即附着，事件实时转发，命令走扩展 API', async (t) => {
  const { d, file, pool, terminal, hostOf } = await setup(t);
  const term = terminal();
  term.start();
  await until(() => hostOf() instanceof TerminalHost);
  const h = (await pool.open(d, file)) as TerminalHost;
  assert.ok(h instanceof TerminalHost);
  assert.equal(h.pid, process.pid);
  assert.equal(term.bridge.role, 'host');
  assert.equal(term.status, '📱');

  const wire: any[] = [];
  h.on('wire', (_k, e) => wire.push(e));
  h.attachClient();
  await until(() => term.status === '📱 1');

  term.reply('你好');
  await until(() => h.buf.messages.length === 1 && !h.buf.isRunning);
  const update = wire.find((e) => e.type === 'message_update');
  assert.equal(update.assistantMessageEvent.delta, '你好');
  assert.equal('partial' in update.assistantMessageEvent, false, '只发增量');
  assert.equal('message' in update, false);

  const st = await h.command({ type: 'get_state' });
  assert.equal(st.data.sessionFile, file);
  assert.equal((await h.command({ type: 'get_commands' })).data.commands.map((c) => c.name).join(), 'fast');
  assert.deepEqual((await h.command({ type: 'get_last_assistant_text' })).data, { text: '你好' });

  await h.command({ type: 'prompt', message: '/fast', images: [] });
  assert.deepEqual(term.sent.at(-1), { content: '/fast', opts: { deliverAs: undefined, expandPromptTemplates: true } });
  term.idle = false;
  await h.command({ type: 'prompt', message: '排队', streamingBehavior: 'steer' });
  assert.equal(term.sent.at(-1).opts.deliverAs, 'steer');
  term.idle = true;
  const r = await h.command({ type: 'clear_queue' });
  assert.equal(r.success, false);

  await h.command({ type: 'set_session_name', name: ' 新名字 ' });
  assert.equal(term.name, '新名字');
  h.detachClient();
});

test('终端退出：页面收到 detached，再次打开时改由后台 Worker 接手', async (t) => {
  const { d, file, pool, terminal, hostOf } = await setup(t);
  const term = terminal();
  term.start();
  await until(() => hostOf() instanceof TerminalHost);
  const h = hostOf()!;
  const wire: any[] = [];
  h.on('wire', (_k, e) => wire.push(e));
  term.quit();
  await until(() => wire.some((e) => e.type === 'detached'));
  assert.equal(wire.find((e) => e.type === 'detached').reason, 'terminal_closed');
  const w = await pool.open(d, file);
  assert.ok(w instanceof Worker);
});

test('手机端 Worker 空闲时终端立即接手；忙时终端等待，运行结束后自动交接', async (t) => {
  const { d, file, pool, terminal, hostOf } = await setup(t);
  const w = (await pool.open(d, file)) as Worker;
  const wire: any[] = [];
  w.on('wire', (_k, e) => wire.push(e));
  await w.command({ type: 'prompt', message: 'dialog' }); // 留下一个待答对话框：Worker 一直忙
  await until(() => w.buf.pending.size === 1);

  const term = terminal();
  term.start();
  await until(() => term.bridge.role === 'blocked');
  assert.equal(term.bridge.blocked!.reason, 'phone_running');
  assert.ok(term.widget?.[0].includes('手机上运行'));
  assert.deepEqual(term.emit('input', { text: 'hi', source: 'interactive' })[0], { action: 'handled' });
  await until(() => wire.some((e) => e.type === 'takeover' && e.takeover));
  assert.equal(w.buf.snapshot('x', d).takeover.pid, process.pid);

  // 这期间页面重新打开拿到的仍是 Worker
  assert.equal(await pool.open(d, file), w);

  await w.answer({ id: 'confirm-id', confirmed: true });
  await until(() => wire.some((e) => e.type === 'detached'));
  assert.equal(wire.find((e) => e.type === 'detached').reason, 'handover');
  assert.ok(!wire.some((e) => e.type === 'exited'), '交接不显示进程退出');
  // 交接期间打开会话：等终端就绪，而不是另起 Worker
  const h = await pool.open(d, file);
  assert.ok(h instanceof TerminalHost);
  assert.equal(term.bridge.role, 'host');
  assert.equal(term.widget, undefined);
});

test('获准时发现文件被别处写过：终端先重新载入会话，再成为宿主', async (t) => {
  const { d, file, pool, terminal, hostOf } = await setup(t);
  const term = terminal();
  await appendFile(file, JSON.stringify({ type: 'message', id: 'from-phone', message: { role: 'user', content: 'x' } }) + '\n');
  assert.equal(fileChangedElsewhere(term.ctx), true);
  term.start();
  await until(() => hostOf() instanceof TerminalHost);
  assert.ok(term.sent.some((s) => s.content === '/remote __sync'));
  assert.ok(term.entries.some((e) => e.id === 'from-phone'), '重新载入了文件');
  assert.equal(fileChangedElsewhere(term.ctx), false);
  const h = await pool.open(d, file);
  assert.equal((await h.command({ type: 'get_messages' })).data.messages.length, 1);
});

test('同一会话的第二个终端被挡住；第一个退出后接手', async (t) => {
  const { file, terminal, hostOf } = await setup(t);
  const a = terminal(),
    b = terminal();
  a.start();
  await until(() => hostOf() instanceof TerminalHost);
  b.start();
  await until(() => b.bridge.role === 'blocked');
  assert.equal(b.bridge.blocked!.reason, 'terminal');
  assert.ok(b.widget?.[0].includes('另一个终端'));
  a.quit();
  await until(() => b.bridge.role === 'host');
  assert.equal((hostOf() as TerminalHost).file, file);
});

test('终端重新加载期间打开会话会等它回来', async (t) => {
  const { d, file, pool, terminal, hostOf } = await setup(t);
  const term = terminal();
  term.start();
  await until(() => hostOf() instanceof TerminalHost);
  const first = hostOf()!;
  const wire: any[] = [];
  first.on('wire', (_k, e) => wire.push(e));
  await first.reload();
  await until(() => wire.some((e) => e.type === 'detached'));
  assert.equal(wire.find((e) => e.type === 'detached').reason, 'reload');
  const again = await pool.open(d, file);
  assert.ok(again instanceof TerminalHost);
  assert.notEqual(again, first);
});

test('ask_user_question：问卷经桥接转给手机，回答经扩展事件送回', async (t) => {
  const { d, file, pool, terminal, hostOf } = await setup(t);
  const term = terminal();
  const answers: any[] = [];
  term.start();
  await until(() => hostOf() instanceof TerminalHost);
  term.bridge.pi.events.on('rpiv:ask-user:answer', (p) => {
    answers.push(p);
    term.bridge.pi.events.emit('rpiv:ask-user:answer-result', {
      ok: p.answers?.length === 1,
      ...(p.answers?.length === 1 ? {} : { code: 'invalid_answer', reason: 'no answer for question 0' }),
      requestId: p.requestId,
      toolCallId: p.toolCallId,
    });
  });
  const q = [{ question: '用哪个？', header: '选择', multiSelect: false, options: [{ label: 'A', description: '', hasPreview: false }] }];
  term.bridge.pi.events.emit('rpiv:ask-user:prompt', { toolCallId: 'call-1', questions: q });
  const h = await pool.open(d, file);
  await until(() => h.buf.asks.size === 1);
  assert.deepEqual(h.buf.snapshot('x', d).asks[0].questions, q);
  await assert.rejects(h.askAnswer({ toolCallId: 'call-1', answers: [] }), /no answer/);
  await h.askAnswer({ toolCallId: 'call-1', answers: [{ questionIndex: 0, optionIndexes: [0] }] });
  assert.deepEqual(answers.at(-1).answers, [{ questionIndex: 0, optionIndexes: [0] }]);
  term.bridge.pi.events.emit('rpiv:ask-user:blocked', { active: false, toolCallId: 'call-1' });
  await until(() => h.buf.asks.size === 0);
  await assert.rejects(h.askAnswer({ toolCallId: 'call-1', answers: [] }), /已经回答/);
});

test('扩展事件转换、排队推断与文件尾读取', async (t) => {
  const tc = toWireEvent({
    type: 'message_update',
    message: { usage: { input: 1 } },
    assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, partial: { content: [{ id: 'c', name: 'read' }] } },
  });
  assert.deepEqual(tc, {
    type: 'message_update',
    usage: { input: 1 },
    assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: 'c', toolName: 'read' },
  });
  assert.deepEqual(toWireEvent({ type: 'thinking_level_select', level: 'high' }), { type: 'thinking_level_changed', level: 'high' });
  assert.equal(toWireEvent({ type: 'turn_start' }), null);
  const q = new QueueTracker();
  q.add('followUp', 'b');
  q.add('steer', 'a');
  assert.equal(q.consume('a'), true);
  assert.deepEqual(q.event(), { type: 'queue_update', steering: [], followUp: ['b'] });
  assert.equal(q.clear(), true);

  const d = await mkdtemp(join(tmpdir(), 'pr-tail-'));
  t.after(() => rm(d, { recursive: true, force: true }));
  const f = join(d, 'big.jsonl');
  await writeFile(f, '{"a":1}\n' + JSON.stringify({ id: 'x', pad: '好'.repeat(70000) }) + '\n\n');
  assert.equal(JSON.parse(lastLine(f)).id, 'x');
  await writeFile(f, '{"only":1}');
  assert.equal(lastLine(f), '{"only":1}');
});
