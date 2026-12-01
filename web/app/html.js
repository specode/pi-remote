// htm 绑定到 Preact 的 h，供各组件用标签模板写 JSX 等价物。
import { h, render, Fragment } from 'preact';
import htm from '../vendor/htm.js';

export const html = htm.bind(h);
export { h, render, Fragment };
export * from 'preact/hooks';
