// Fixture: LF-only RPC process, never loads Pi or talks to any model.
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
if (Object.keys(process.env).some((k) => k.startsWith('PI_SUBAGENT_')))
  throw Error('inherited subagent control environment');
const args = process.argv.slice(2),
  id = randomUUID();
const state = {
  sessionFile: args.includes('--session')
    ? args[args.indexOf('--session') + 1]
    : join(process.cwd(), id + '.jsonl'),
  sessionId: id,
  isStreaming: false,
  messageCount: 0,
};
const messages = [];
let finish = null;
const send = (r) => process.stdout.write(JSON.stringify(r) + '\n');
const status = (statusKey, statusText) =>
  send({ type: 'extension_ui_request', method: 'setStatus', id: randomUUID(), statusKey, statusText });
const msg = (m) => {
  messages.push(m);
  state.messageCount = messages.length;
  send({ type: 'message_end', message: m });
};
function settle() {
  if (!state.isStreaming) return;
  msg({ role: 'assistant', content: [{ type: 'text', text: '好\u2028了' }], stopReason: 'stop' });
  appendFileSync(state.sessionFile, '{}\n');
  state.isStreaming = false;
  send({ type: 'agent_end' });
  send({ type: 'agent_settled' });
}
function command(q) {
  const ok = (data) => send({ id: q.id, type: 'response', command: q.type, success: true, data });
  switch (q.type) {
    case 'get_state':
      ok(state);
      break;
    case 'get_messages':
      ok({ messages });
      break;
    case 'get_available_models':
      ok({ models: [
        { provider: 'a', id: 'one', name: 'First', headers: { fixture: 'not picker data' } },
        { provider: 'b', id: 'two', name: 'Second', reasoning: true },
      ] });
      break;
    case 'get_commands':
      setTimeout(() => ok({ commands: ['slow'] }), 25);
      break;
    case 'get_session_stats':
      ok({ marker: 'fast' });
      break;
    case 'prompt':
      if (q.message === 'crash') {
        process.stderr.write('fake-pi: simulated crash\n', () => process.exit(7));
        break;
      }
      state.isStreaming = true;
      send({ type: 'agent_start' });
      msg({ role: 'user', content: q.images?.length ? [{ type: 'text', text: q.message }, ...q.images] : q.message });
      send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
      send({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '好\u2028' },
      });
      if (q.message === 'dialog')
        send({ type: 'extension_ui_request', id: 'confirm-id', method: 'confirm', title: '继续吗？', timeout: 60000 });
      ok({ disposition: 'started' });
      break;
    case 'extension_ui_response':
      status('confirmed', String(q.confirmed));
      settle();
      break;
    case 'abort':
      settle();
      ok();
      break;
    case 'set_session_name':
      state.sessionName = q.name;
      appendFileSync(state.sessionFile, JSON.stringify({ type: 'session_info', name: q.name }) + '\n');
      send({ type: 'session_info_changed', name: q.name });
      ok();
      break;
    default:
      send({ id: q.id, type: 'response', command: q.type, success: false, error: 'fake: unsupported' });
  }
}
status('fake', 'ready');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let n;
  while ((n = buf.indexOf('\n')) !== -1) {
    const s = buf.slice(0, n);
    buf = buf.slice(n + 1);
    if (s) command(JSON.parse(s));
  }
});
process.stdin.on('end', () => {
  if (args.includes('--ignore-eof')) {
    process.on('SIGTERM', () => {});
    finish = setInterval(() => {}, 1000);
  } else clearInterval(finish);
});
