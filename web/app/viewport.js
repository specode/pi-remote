// 移动端键盘适配：把应用容器的高度和位置跟随 visualViewport。
// iOS Safari 弹出键盘时只缩小可视视口、不缩小布局视口，fixed 布局的底部输入框会被键盘挡住；
// 这里把可视视口的高度/偏移写进 CSS 变量，.app 用它定位，输入框就始终贴在键盘上方。
// Android Chrome 另由 <meta viewport interactive-widget=resizes-content> 直接缩小布局视口。

export function installViewportFit() {
  const root = document.documentElement;
  const vv = window.visualViewport;
  let raf = 0;
  const apply = () => {
    raf = 0;
    const h = vv ? vv.height : innerHeight;
    root.style.setProperty('--app-h', h + 'px');
    root.style.setProperty('--app-top', (vv ? vv.offsetTop : 0) + 'px');
    // 可视高度明显小于布局高度时认为键盘已弹出：去掉底部安全区留白
    root.classList.toggle('kb-open', !!vv && innerHeight - vv.height > 120);
  };
  const schedule = () => raf || (raf = requestAnimationFrame(apply));
  apply();
  addEventListener('resize', schedule);
  vv?.addEventListener('resize', schedule);
  vv?.addEventListener('scroll', schedule);
  // iOS 在聚焦输入框时可能滚动整个文档；容器已经跟随可视视口，这里把文档滚动复位
  addEventListener('scroll', () => {
    if (scrollY !== 0 && !root.classList.contains('kb-open')) scrollTo(0, 0);
  });
}
