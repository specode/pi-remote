import test from 'node:test';
import assert from 'node:assert/strict';
import { Media, expandPath, sniffImage } from '../src/media/index.ts';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');
export const pngBlock = (tail = 'x') => ({ type: 'image', mimeType: 'image/png', data: b64(Buffer.concat([PNG, Buffer.from(tail)])) });

test('魔数判定：只认 png/jpeg/gif/webp，SVG、HTML、截断的文件头一律拒绝', () => {
  assert.equal(sniffImage(PNG), 'image/png');
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffImage(Buffer.from('GIF89a')), 'image/gif');
  assert.equal(sniffImage(Buffer.from('GIF87a')), 'image/gif');
  assert.equal(sniffImage(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  for (const s of ['<svg xmlns="http://www.w3.org/2000/svg"/>', '<html>', 'GIF88a', 'RIFF\0\0\0\0WAVE', '', '\x89PNG'])
    assert.equal(sniffImage(Buffer.from(s)), null, JSON.stringify(s));
});

test('路径展开：绝对路径与 ~ 可用；相对路径、~user、NUL、超长与非字符串拒绝', () => {
  assert.equal(expandPath('/tmp/a.png', '/home/me'), '/tmp/a.png');
  assert.equal(expandPath('~/x/a.png', '/home/me'), '/home/me/x/a.png');
  assert.equal(expandPath('~', '/home/me'), '/home/me');
  for (const bad of ['a.png', './a.png', '~other/a.png', '/tmp/\0.png', '', null, 42, '/' + 'a'.repeat(5000)])
    assert.throws(() => expandPath(bad, '/home/me'), (e: any) => e.status === 400, String(bad));
});

test('外置引用：图片块换成内容地址，其余子树保持原引用；不认识的 MIME 原样保留', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'hi' }, pngBlock()] },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'image', mimeType: 'image/svg+xml', data: b64('<svg/>') }] },
  ];
  const host = { buf: { messages, streamingMessage: null, runningTools: new Map() } };
  const media = new Media(() => [host]);
  const out = media.externalize({ messages, other: { a: 1 } });
  assert.notEqual(out.messages, messages);
  assert.equal(out.messages[1], messages[1], '没有图片的消息不复制');
  assert.equal(out.messages[2], messages[2]);
  const ref = out.messages[0].content[1];
  assert.equal(ref.data, undefined);
  assert.equal(ref.mimeType, 'image/png');
  assert.match(ref.mediaUrl, /^\/api\/media\/[0-9a-f]{64}$/);
  assert.equal(messages[0].content[1].data.length > 0, true, '不修改原对象');
  const got = media.get(ref.mediaUrl.slice(11));
  assert.equal(got.mime, 'image/png');
  assert.deepEqual(got.bytes, Buffer.from(messages[0].content[1].data, 'base64'));
  assert.equal(media.get('0'.repeat(64)), null);
});

test('查找：缓冲里换了新对象也能按内容扫描找到；只在事件里出现过的块靠近期缓存，超出预算后淘汰', () => {
  const host = { buf: { messages: [] as any[], streamingMessage: null as any, runningTools: new Map() } };
  const media = new Media(() => [host], 40);
  const a = pngBlock('a'.repeat(10));
  const h = media.externalize(a).mediaUrl.slice(11);
  host.buf.messages = [{ role: 'user', content: [JSON.parse(JSON.stringify(a))] }];
  assert.ok(media.get(h), '内容相同的新对象');
  host.buf.messages = [];
  host.buf.runningTools.set('t', { partialResult: { content: [a] } });
  assert.ok(media.get(h), '运行中工具的部分结果');
  host.buf.runningTools.clear();
  const ev = { type: 'tool_execution_end', result: { content: [pngBlock('b')] } };
  const out = media.event(ev);
  assert.equal(media.event(ev), out, '同一事件只转换一次');
  const hb = out.result.content[0].mediaUrl.slice(11);
  assert.ok(media.get(hb), '事件里的块进入近期缓存');
  // 近期缓存按字符数设上限，超出后淘汰最早的
  media.event({ type: 'x', block: pngBlock('c') });
  const recent = (media as any).recent as Map<string, unknown>;
  assert.equal(recent.has(hb), false);
  assert.ok((media as any).recentChars <= 40);
});

test('数据不是声明的位图时拒绝输出', () => {
  const bad = { type: 'image', mimeType: 'image/png', data: b64('<svg onload=alert(1)>') };
  const host = { buf: { messages: [{ role: 'user', content: [bad] }], streamingMessage: null, runningTools: new Map() } };
  const media = new Media(() => [host]);
  const h = media.externalize(host.buf.messages)[0].content[0].mediaUrl.slice(11);
  assert.throws(() => media.get(h), (e: any) => e.status === 415);
});
