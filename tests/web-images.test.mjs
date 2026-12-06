// 图片来源判定（web/app/image-src.js）的单元测试：纯函数，不依赖 DOM。
import test from 'node:test';
import assert from 'node:assert/strict';

const I = await import(new URL('../web/app/image-src.js', import.meta.url));
const cwd = '/Users/me/proj';
const local = (path) => ({ kind: 'local', path, src: '/api/image?path=' + encodeURIComponent(path) });

test('Markdown 图片来源：本机绝对 / ~ / 相对 / file:// 改写到 /api/image', () => {
  assert.deepEqual(I.classifyImageSrc('/tmp/a.png', cwd), local('/tmp/a.png'));
  assert.deepEqual(I.classifyImageSrc('~/Pictures/a.png', cwd), local('~/Pictures/a.png'));
  assert.deepEqual(I.classifyImageSrc('out/a.png', cwd), local('/Users/me/proj/out/a.png'));
  assert.deepEqual(I.classifyImageSrc('./out/../b.png', cwd), local('/Users/me/proj/b.png'));
  assert.deepEqual(I.classifyImageSrc('../../../../x.png', cwd), local('/x.png'), '.. 不越过根');
  assert.deepEqual(I.classifyImageSrc('file:///tmp/a%20b.png', cwd), local('/tmp/a b.png'));
  assert.deepEqual(I.classifyImageSrc('file://localhost/tmp/x.png', cwd), local('/tmp/x.png'));
  // marked 会把中文、空格做百分号编码；本机路径先解码
  assert.deepEqual(I.classifyImageSrc('/tmp/%E5%9B%BE%20%E7%89%87.png', cwd), local('/tmp/图 片.png'));
  assert.deepEqual(I.classifyImageSrc('/tmp/100%.png', cwd), local('/tmp/100%.png'), '无效编码保持原样');
  assert.equal(I.classifyImageSrc('/a/b.png', cwd).src, '/api/image?path=%2Fa%2Fb.png');
});

test('Markdown 图片来源：远程只认 https，http 只给链接，其余协议一律拒绝', () => {
  assert.deepEqual(I.classifyImageSrc('https://example.com/a.png?x=1', cwd), {
    kind: 'remote',
    url: 'https://example.com/a.png?x=1',
    host: 'example.com',
  });
  assert.equal(I.classifyImageSrc('//cdn.example.com/a.png', cwd).kind, 'remote');
  assert.deepEqual(I.classifyImageSrc('http://example.com/a.png', cwd), { kind: 'insecure', url: 'http://example.com/a.png' });
  assert.equal(I.classifyImageSrc('data:image/png;base64,AAAA', cwd).kind, 'data');
  for (const bad of [
    'data:image/svg+xml;base64,PHN2Zz4=',
    'data:text/html,<script>',
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'blob:https://x/y',
    'file://evil.host/share/a.png',
    'ftp://x/a.png',
    'https://',
    '',
    '   ',
    null,
    '~other/a.png',
    '/tmp/a\0.png',
  ])
    assert.equal(I.classifyImageSrc(bad, cwd).kind, 'blocked', String(bad));
  assert.equal(I.classifyImageSrc('rel.png', null).kind, 'blocked', '没有工作目录时不解析相对路径');
});

test('消息图片块：base64 生成 data URL，外置引用只接受 /api/media/<sha256>，非位图 MIME 忽略', () => {
  assert.equal(I.imageBlockSrc({ type: 'image', mimeType: 'image/png', data: 'AAAA' }), 'data:image/png;base64,AAAA');
  const h = 'a'.repeat(64);
  assert.equal(I.imageBlockSrc({ type: 'image', mimeType: 'image/jpeg', mediaUrl: '/api/media/' + h }), '/api/media/' + h);
  for (const b of [
    { mimeType: 'image/svg+xml', data: 'AAAA' },
    { mimeType: 'image/png', mediaUrl: 'https://evil/x.png' },
    { mimeType: 'image/png', mediaUrl: '/api/image?path=/etc/passwd' },
    { mimeType: 'image/png', mediaUrl: '/api/media/' + h + '/../x' },
    { mimeType: 'image/png' },
    null,
  ])
    assert.equal(I.imageBlockSrc(b), null, JSON.stringify(b));
});

test('工具里的本机图片：只取结构化路径字段，按工作目录解析、去重、限量；不从正文和命令里猜', () => {
  const details = {
    savedPaths: ['/tmp/gen/a.png', '/tmp/gen/a.png', '/tmp/gen/b.JPG'],
    items: [{ mimeType: 'image/png', outputPath: 'out/c.webp' }],
    content: 'Saved: /tmp/not-this.png',
    truncation: { content: '/tmp/no.png' },
  };
  const args = { command: 'open /tmp/cmd.png', path: '~/shots/d.gif', prompt: 'draw /tmp/p.png', file_path: 'notes.md' };
  assert.deepEqual(
    I.toolImagePaths({ args, details, cwd }).map((p) => p.path),
    ['/tmp/gen/a.png', '/tmp/gen/b.JPG', '/Users/me/proj/out/c.webp', '~/shots/d.gif'],
  );
  const one = I.toolImagePaths({ details: { savedPaths: ['/tmp/50%.png'] } })[0];
  assert.deepEqual(one, { path: '/tmp/50%.png', src: '/api/image?path=%2Ftmp%2F50%25.png', name: '50%.png' });
  assert.deepEqual(I.toolImagePaths({ args: { path: 'https://x/a.png' } }), []);
  assert.deepEqual(I.toolImagePaths({ args: { path: 'rel.png' } }), [], '无工作目录');
  assert.deepEqual(I.toolImagePaths({}), []);
  const many = { paths: Array.from({ length: 20 }, (_, i) => `/tmp/${i}.png`) };
  assert.equal(I.toolImagePaths({ details: many }).length, 8);
});
