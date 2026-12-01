# web/vendor 第三方文件

全部来自 npm registry 的正式发布包，单文件原样复制（仅把扩展名 `.mjs` 改为 `.js`，
以免静态服务的 MIME 表缺少 `.mjs`；文件内容未做任何修改）。不走 CDN。
`hooks.js` 里的 `import "preact"` 由 `web/index.html` 的 import map 解析到 `./vendor/preact.js`。

| 文件 | 包与版本 | 包内路径 | 许可 | SHA-256 |
|---|---|---|---|---|
| preact.js | preact@11.2.0 | dist/preact.mjs | MIT | bdcbd9abdf2c77c5c45326eab42191e949222d479d0d5f69467387a77040cb55 |
| hooks.js | preact@11.2.0 | hooks/dist/hooks.mjs | MIT | e862ab2973aa6455eaa0f77c5d832d2157d6be59a17c8ba546550a575b58c6b4 |
| htm.js | htm@3.1.1 | dist/htm.mjs | Apache-2.0 | ab33dd3f38059b9be4d5f5350128eefb2356639c4e0bbe9d9e8b3ba75847e9e4 |
| marked.js | marked@18.3.0 | lib/marked.esm.js | MIT | 4d2d824f3035e79b6887380d88c6c9ca0958215d1f4f6c053c562d60babc7172 |
| purify.js | dompurify@3.5.0 | dist/purify.es.mjs | MPL-2.0 OR Apache-2.0 | 5e8c53cd086a012531fc754ee6a7ad7a02e8a06fc4dadd805b912e128c3f6c58 |

来源 tarball：

- https://registry.npmjs.org/preact/-/preact-11.2.0.tgz
- https://registry.npmjs.org/htm/-/htm-3.1.1.tgz
- https://registry.npmjs.org/marked/-/marked-18.3.0.tgz
- https://registry.npmjs.org/dompurify/-/dompurify-3.5.0.tgz

许可文本见 `licenses/`。文件末尾的 `sourceMappingURL` 注释指向未随附的 `.map`，
只在打开开发者工具时产生一次 404，不影响运行。

## 升级

```sh
d=$(mktemp -d) && cd "$d" && npm pack preact@<版本> && tar xzf preact-*.tgz
cp package/dist/preact.mjs        <repo>/web/vendor/preact.js
cp package/hooks/dist/hooks.mjs   <repo>/web/vendor/hooks.js
# 其余同理；更新本表的版本与 SHA-256（shasum -a 256 web/vendor/*.js）
```
